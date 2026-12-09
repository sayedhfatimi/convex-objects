import { v } from "convex/values";
import { adapterKindOf } from "../providers/presets.js";
import { capabilityError } from "../providers/s3/errors.js";
import { resolveTarget } from "../providers/s3/target.js";
import { assertSafeKey, keyUnderPrefix } from "../shared/keys.js";
import {
  MAX_BATCH,
  type ObjectId,
  ObjectsError,
  type RuntimeConfig,
  type UploadTarget,
} from "../shared/types.js";
import { vRuntimeConfig, vUploadTarget } from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { type MutationCtx, mutation } from "./_generated/server.js";
import { type NamedStore, recordConfig, storeOf } from "./config.js";
import { requireForStore } from "./credentials.js";
import { LIVE, rowsAtKey } from "./queries.js";
import { reserve } from "./usage.js";

/** The lower-cased type without parameters: `Image/PNG; q=1` is `image/png`. */
export const essence = (contentType: string) =>
  (contentType.split(";")[0] ?? "").trim().toLowerCase();

function checkSize(store: NamedStore, size: number | undefined): void {
  if (size === undefined) return;
  if (!Number.isInteger(size) || size < 0) {
    throw new Error(`size must be a whole number of bytes, got ${size}`);
  }
  const max = store.config.maxSize;
  if (max !== undefined && size > max) {
    throw new ObjectsError(
      "TOO_LARGE",
      `${size} bytes is over store "${store.name}"'s limit of ${max}`,
    );
  }
}

function checkType(store: NamedStore, contentType: string): void {
  const type = essence(contentType);
  if (!/^[^\s/]+\/[^\s/]+$/.test(type)) {
    throw new ObjectsError(
      "TYPE_REFUSED",
      `"${contentType}" is not a content type`,
    );
  }
  const accept = store.config.accept;
  if (accept === undefined) return;
  const ok = accept.some((pattern) => {
    const p = essence(pattern);
    if (p === "*" || p === "*/*") return true;
    return p.endsWith("/*") ? type.startsWith(p.slice(0, -1)) : p === type;
  });
  if (!ok) {
    throw new ObjectsError(
      "TYPE_REFUSED",
      `store "${store.name}" does not accept ${type} (accepts ${accept.join(", ")})`,
    );
  }
}

/**
 * Throws unless `size` fits one signed PUT. Multipart is decided by the
 * store's threshold, or forced past the provider's single-PUT limit; it needs
 * a provider call to start, so it can't begin in a transaction.
 */
function checkSinglePut(store: NamedStore, size: number | undefined): void {
  if (size === undefined) return;
  const { multipart, maxSinglePut } = store.caps;
  const overSingle = size > maxSinglePut;
  if (store.adapter.uploadUrl) {
    // Convex storage takes one upload of any size up to its limit: no
    // threshold, and nothing to split into above it.
    if (overSingle) {
      throw new ObjectsError(
        "TOO_LARGE",
        `${size} bytes is over store "${store.name}"'s single-upload limit of ${maxSinglePut}`,
      );
    }
    return;
  }
  if (
    !overSingle &&
    (multipart === false || size < store.config.multipartThreshold)
  ) {
    return;
  }
  if (multipart === false) {
    throw capabilityError(
      "multipart",
      `an upload of ${size} bytes (over the single-PUT limit)`,
    );
  }
  throw new ObjectsError(
    "CAPABILITY",
    "multipart uploads start from an action",
    "multipart",
  );
}

/** Throws unless `key` may be registered in `store` now. */
async function checkAppKey(
  ctx: MutationCtx,
  store: NamedStore,
  key: string,
): Promise<void> {
  if (!store.caps.appKeys)
    throw capabilityError("appKeys", "an app-chosen key");
  assertSafeKey(key);
  const prefix = store.config.keyPrefix;
  if (!keyUnderPrefix(key, prefix)) {
    throw new ObjectsError(
      "KEY_INVALID",
      `invalid key: "${key}" is not under store "${store.name}"'s prefix "${prefix}"`,
    );
  }
  // Global per (store, key), across tenants: tenants sharing a bucket share
  // its keys, so a second tenant's upload to a key another holds would
  // overwrite the same physical object. Reads by key are tenant-scoped
  // (`resolveRef`); taking a key is not.
  const rows = await rowsAtKey(ctx, store.name, key);
  // On an immutable store a key is never reused, tombstones included, so a
  // CDN-cached object never changes under its URL.
  const taken = store.config.immutable
    ? rows.length > 0
    : rows.some((r) => LIVE.has(r.status));
  if (taken) {
    throw new ObjectsError(
      "KEY_TAKEN",
      `key "${key}" is already registered in store "${store.name}"`,
    );
  }
}

export type PendingInput = {
  owner: string;
  tenant?: string;
  contentType: string;
  size?: number;
  key?: string;
  metadata?: Record<string, unknown>;
  expiresAt?: number;
  contentDisposition?: string;
};

/**
 * Checks one upload against the store (limits, type, key, stored headers) and
 * inserts its `pending` row, with `pendingExpiresAt` and a scheduled
 * `housekeeping.due` then. The key is the app's, else `keyPrefix + id` on any
 * S3 store; a Convex store's row gets its key (the storage id) on completion. Quota is the
 * caller's: a batch reserves once for all its rows.
 */
export async function insertPending(
  ctx: MutationCtx,
  store: NamedStore,
  input: PendingInput,
): Promise<{ id: Id<"objects">; key?: string }> {
  checkSize(store, input.size);
  checkType(store, input.contentType);
  if (input.contentDisposition !== undefined && !store.caps.storedHeaders) {
    throw capabilityError(
      "storedHeaders",
      "an object's own Content-Disposition",
    );
  }
  if (input.key !== undefined) await checkAppKey(ctx, store, input.key);

  const now = Date.now();
  const pendingExpiresAt = now + store.config.pendingTtl * 1000;
  const id = await ctx.db.insert("objects", {
    store: store.name,
    owner: input.owner,
    status: "pending",
    contentType: input.contentType,
    origin: "upload",
    createdAt: now,
    pendingExpiresAt,
    ...(input.key === undefined ? {} : { key: input.key }),
    ...(input.tenant === undefined ? {} : { tenant: input.tenant }),
    ...(input.size === undefined ? {} : { declaredSize: input.size }),
    ...(store.config.cacheControl === undefined
      ? {}
      : { cacheControl: store.config.cacheControl }),
    ...(input.contentDisposition === undefined
      ? {}
      : { contentDisposition: input.contentDisposition }),
    ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
  });
  let key = input.key;
  // Every S3 store keys by `keyPrefix + id` by default (`appKeys: false` only
  // refuses app-chosen keys); a Convex row's key is its storage id, known on
  // completion.
  if (key === undefined && adapterKindOf(store.config) === "s3") {
    key = store.config.keyPrefix + id;
    await ctx.db.patch(id, { key });
  }
  await ctx.scheduler.runAt(pendingExpiresAt, internal.housekeeping.due, {
    id,
  });
  return key === undefined ? { id } : { id, key };
}

type Signer = (
  key: string | undefined,
  headers: { contentType: string; contentDisposition?: string },
) => Promise<UploadTarget>;

/**
 * Signs uploads to one store: PUTs to each row's key (S3), or upload URLs
 * (Convex storage). Credentials are fetched and the target resolved once, so
 * a batch shares one signing client and its derived key.
 */
async function signer(
  ctx: MutationCtx,
  config: RuntimeConfig,
  store: NamedStore,
  tenant: string | undefined,
): Promise<Signer> {
  const { uploadUrl } = store.adapter;
  if (uploadUrl) {
    return async () => ({
      kind: "convex",
      url: await uploadUrl({ storage: ctx.storage }),
    });
  }
  const creds = await requireForStore(
    ctx,
    config,
    store.name,
    tenant,
    "upload",
  );
  const target = resolveTarget(store.config, creds, store.name);
  const now = Date.now();
  const ttl = Math.min(store.config.linkTtl, store.caps.maxLinkTtl);
  const { cacheControl } = store.config;
  return async (key, headers) => {
    if (key === undefined) {
      throw new Error(`store "${store.name}": an S3 upload needs a key`);
    }
    const signed = await store.adapter.presignPut({ target }, key, {
      ttl,
      signedAt: now,
      contentType: headers.contentType,
      ...(cacheControl === undefined ? {} : { cacheControl }),
      ...(headers.contentDisposition === undefined
        ? {}
        : { contentDisposition: headers.contentDisposition }),
    });
    return { kind: "put", ...signed, expiresAt: now + ttl * 1000 };
  };
}

const vMetadata = v.record(v.string(), v.any());

/**
 * Registers one upload as `pending` and returns where to send its bytes, in
 * one transaction. Single PUTs and Convex uploads only: past the store's
 * multipart threshold the upload starts from an action.
 */
export const create = mutation({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    owner: v.string(),
    tenant: v.optional(v.string()),
    contentType: v.string(),
    size: v.number(),
    key: v.optional(v.string()),
    metadata: v.optional(vMetadata),
    expiresAt: v.optional(v.number()),
    contentDisposition: v.optional(v.string()),
  },
  returns: v.object({ id: v.string(), target: vUploadTarget }),
  handler: async (ctx, { config, store: name, ...input }) => {
    await recordConfig(ctx, config);
    const store = storeOf(config, name);
    // Any throw below rolls the whole transaction back, row included.
    const { id, key } = await insertPending(ctx, store, input);
    checkSinglePut(store, input.size);
    await reserve(ctx, store, input.tenant, input.owner, input.size);
    const sign = await signer(ctx, config, store, input.tenant);
    return { id: id as unknown as ObjectId, target: await sign(key, input) };
  },
});

/**
 * Registers many uploads to app-chosen keys (a worker's hour of part files)
 * and signs a PUT for each, in one transaction of at most 500 (the client's
 * `uploadLinks` splits bigger lists across mutations when called from an
 * action). `size` may be left out only on a store without a quota.
 */
export const createBatch = mutation({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    owner: v.string(),
    tenant: v.optional(v.string()),
    items: v.array(
      v.object({
        key: v.string(),
        contentType: v.string(),
        size: v.optional(v.number()),
      }),
    ),
  },
  returns: v.object({
    ids: v.array(v.string()),
    targets: v.array(vUploadTarget),
  }),
  handler: async (ctx, { config, store: name, owner, tenant, items }) => {
    if (items.length > MAX_BATCH) {
      throw new Error(
        `createBatch takes at most ${MAX_BATCH} items, got ${items.length}: call uploadLinks from an action to split a longer list`,
      );
    }
    await recordConfig(ctx, config);
    const store = storeOf(config, name);
    if (!store.caps.appKeys)
      throw capabilityError("appKeys", "app-chosen keys");
    let bytes = 0;
    for (const item of items) {
      if (item.size === undefined && store.config.quota) {
        throw new ObjectsError(
          "QUOTA",
          `store "${name}" has a quota, so every item needs a size`,
        );
      }
      checkSize(store, item.size);
      checkSinglePut(store, item.size);
      bytes += item.size ?? 0;
    }
    await reserve(ctx, store, tenant, owner, bytes, items.length);
    const sign = await signer(ctx, config, store, tenant);
    const ids: ObjectId[] = [];
    const targets: UploadTarget[] = [];
    for (const item of items) {
      const { id, key } = await insertPending(ctx, store, {
        owner,
        contentType: item.contentType,
        key: item.key,
        ...(tenant === undefined ? {} : { tenant }),
        ...(item.size === undefined ? {} : { size: item.size }),
      });
      ids.push(id as unknown as ObjectId);
      targets.push(await sign(key, item));
    }
    return { ids, targets };
  },
});
