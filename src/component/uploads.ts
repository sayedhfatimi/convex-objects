import { v } from "convex/values";
import { adapterKindOf } from "../providers/presets.js";
import { capabilityError } from "../providers/s3/errors.js";
import { resolveTarget } from "../providers/s3/target.js";
import { assertSafeKey, keyUnderPrefix } from "../shared/keys.js";
import {
  MAX_BATCH,
  type ObjectId,
  type ObjectRef,
  ObjectsError,
  type RuntimeConfig,
  type UploadTarget,
} from "../shared/types.js";
import {
  vCompletedParts,
  vObjectRef,
  vRuntimeConfig,
  vUploadTarget,
} from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  type ActionCtx,
  action,
  internalMutation,
  type MutationCtx,
  mutation,
} from "./_generated/server.js";
import {
  configForRow,
  type NamedStore,
  recordConfig,
  storeOf,
} from "./config.js";
import { requireForStore, scrubError, secretsOf } from "./credentials.js";
import { keyHeld, resolveRef, rowsAtKey } from "./queries.js";
import { adjust, heldBytes, reserve } from "./usage.js";
import {
  awaited,
  type CompletedParts,
  enqueueVerify,
  essence,
} from "./verify.js";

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

export function checkType(store: NamedStore, contentType: string): void {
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

/**
 * Throws unless `key` may be registered in `store` now. Returns whether the
 * key is fresh: no row of any status has ever held it, so no object should
 * be there (a tombstone's bytes may still await a provider delete).
 */
async function checkAppKey(
  ctx: MutationCtx,
  store: NamedStore,
  key: string,
): Promise<boolean> {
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
  // CDN-cached object never changes under its URL. An open replacement's key
  // is held as a live row's is.
  const taken =
    (store.config.immutable && rows.length > 0) ||
    (await keyHeld(ctx, store.name, key));
  if (taken) {
    throw new ObjectsError(
      "KEY_TAKEN",
      `key "${key}" is already registered in store "${store.name}"`,
    );
  }
  return rows.length === 0;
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
 * caller's: a batch reserves once for all its rows. `fresh` says no object
 * should exist at the key yet: always for a component key, and for an app
 * key that no row has ever held.
 */
export async function insertPending(
  ctx: MutationCtx,
  configHash: string,
  store: NamedStore,
  input: PendingInput,
): Promise<{ id: Id<"objects">; key?: string; fresh: boolean }> {
  checkSize(store, input.size);
  checkType(store, input.contentType);
  if (input.contentDisposition !== undefined && !store.caps.storedHeaders) {
    throw capabilityError(
      "storedHeaders",
      "an object's own Content-Disposition",
    );
  }
  const fresh =
    input.key === undefined || (await checkAppKey(ctx, store, input.key));

  const now = Date.now();
  const pendingExpiresAt = now + store.config.pendingTtl * 1000;
  const id = await ctx.db.insert("objects", {
    store: store.name,
    owner: input.owner,
    status: "pending",
    contentType: input.contentType,
    origin: "upload",
    configHash,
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
    ...(input.key === undefined ? { componentKey: true } : {}),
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
  return key === undefined ? { id, fresh } : { id, key, fresh };
}

type Signer = (
  key: string | undefined,
  headers: { contentType: string; contentDisposition?: string },
  guard: {
    /** The declared size, signed as `content-length` where the store can. */
    size?: number;
    /**
     * No object should be at the key, so the PUT may carry `If-None-Match: *`
     * (where the store honours it) and the link can't overwrite once used.
     * Only `insertPending`'s `fresh` may set it, and `replace` to a
     * component key's fresh key; `replace` to an app key overwrites the
     * same key and passes `false`. Server-side writes (put, copy, restore)
     * never sign the condition.
     */
    fresh: boolean;
  },
) => Promise<UploadTarget>;

/**
 * Signs uploads to one store: PUTs to each row's key (S3), or upload URLs
 * (Convex storage). Credentials are fetched and the target resolved once, so
 * a batch shares one signing client and its derived key. A PUT link lives
 * for the store's `uploadTtl`, not `linkTtl`: a used link stays valid until
 * it expires, so its window is kept short.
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
  const ttl = store.config.uploadTtl;
  const { cacheControl } = store.config;
  return async (key, headers, guard) => {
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
      ...(guard.size === undefined ? {} : { contentLength: guard.size }),
      ...(guard.fresh ? { ifNoneMatch: true } : {}),
    });
    return { kind: "put", ...signed, expiresAt: now + ttl * 1000 };
  };
}

const vMetadata = v.record(v.string(), v.any());

/** One upload's arguments, for `create` and `startMultipart` alike. */
const vCreateArgs = {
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
};

/**
 * Registers one upload as `pending` and returns where to send its bytes, in
 * one transaction. Single PUTs and Convex uploads only: past the store's
 * multipart threshold the upload starts from an action (`startMultipart`).
 */
export const create = mutation({
  args: vCreateArgs,
  returns: v.object({ id: v.string(), target: vUploadTarget }),
  handler: async (ctx, { config, store: name, ...input }) => {
    await recordConfig(ctx, config);
    const store = storeOf(config, name);
    // Any throw below rolls the whole transaction back, row included.
    const { id, key, fresh } = await insertPending(
      ctx,
      config.hash,
      store,
      input,
    );
    checkSinglePut(store, input.size);
    await reserve(ctx, store, input.tenant, input.owner, input.size);
    const sign = await signer(ctx, config, store, input.tenant);
    return {
      id: id as unknown as ObjectId,
      target: await sign(key, input, { size: input.size, fresh }),
    };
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
      const { id, key, fresh } = await insertPending(ctx, config.hash, store, {
        owner,
        contentType: item.contentType,
        key: item.key,
        ...(tenant === undefined ? {} : { tenant }),
        ...(item.size === undefined ? {} : { size: item.size }),
      });
      ids.push(id as unknown as ObjectId);
      targets.push(
        await sign(key, item, {
          ...(item.size === undefined ? {} : { size: item.size }),
          fresh,
        }),
      );
    }
    return { ids, targets };
  },
});

const describeRef = (ref: ObjectRef | string) =>
  typeof ref === "string"
    ? `id ${ref}`
    : `key "${ref.key}" in store "${ref.store}"`;

/**
 * A key no row has used: `keyPrefix + id + "." + time`, so a component key
 * stays under the prefix and tied to its row; never the row's own keys, its
 * strays, or a key any row is registered at or replacing to.
 */
export async function freshKey(
  ctx: MutationCtx,
  store: NamedStore,
  row: Doc<"objects">,
  now: number,
): Promise<string> {
  const base = `${store.config.keyPrefix}${row._id}.${now.toString(36)}`;
  const own = new Set([
    row.key,
    row.replacing?.key,
    ...(row.strays ?? []).map((s) => s.key),
  ]);
  const used = async (key: string) =>
    own.has(key) ||
    (await rowsAtKey(ctx, store.name, key)).length > 0 ||
    (await keyHeld(ctx, store.name, key));
  let key = base;
  for (let n = 2; await used(key); n++) key = `${base}-${n}`;
  return key;
}

/** An upload of `size` bytes to `store` goes multipart: an S3 store past its threshold or its single-PUT limit. */
function needsMultipart(store: NamedStore, size: number): boolean {
  return (
    !store.adapter.uploadUrl &&
    store.caps.multipart !== false &&
    (size >= store.config.multipartThreshold || size > store.caps.maxSinglePut)
  );
}

const vReplaceArgs = {
  config: vRuntimeConfig,
  ref: vObjectRef,
  contentType: v.string(),
  size: v.number(),
  expiresAt: v.optional(v.number()),
};

/**
 * `replace`'s transaction, for the mutation and the action alike: checks the
 * replace, re-counts the quota and opens the replacement on the row. A
 * component key gets a fresh key each time, so a superseded replacement's
 * link can never reach the object; the superseded key becomes a stray,
 * deleted once its link has expired (its multipart, if any, aborted at
 * once). With `multipart` allowed (an action), an upload past the store's
 * threshold is planned as multipart instead of refused.
 */
async function openReplacement(
  ctx: MutationCtx,
  args: {
    config: RuntimeConfig;
    ref: ObjectRef | string;
    contentType: string;
    size: number;
    expiresAt?: number;
  },
  allowMultipart: boolean,
) {
  const { config, ref, contentType, size, expiresAt } = args;
  await recordConfig(ctx, config);
  const row = await resolveRef(ctx, ref);
  if (row === null) {
    throw new ObjectsError("NOT_FOUND", `no object at ${describeRef(ref)}`);
  }
  const found = await configForRow(ctx, row);
  if (found === null) {
    throw new Error(
      `object ${row._id}: the config it was created under is missing`,
    );
  }
  const { store } = found;
  if (store.config.immutable) {
    throw new ObjectsError(
      "IMMUTABLE",
      `store "${store.name}" is immutable: its objects can't be replaced`,
    );
  }
  const open = row.replacing;
  if (
    (row.status !== "ready" && row.status !== "replacing") ||
    open?.completedBy !== undefined
  ) {
    throw new ObjectsError(
      "NOT_READY",
      open?.completedBy !== undefined
        ? `object ${row._id} is verifying its replacement`
        : `object ${row._id} is ${row.status}: only a ready object can be replaced`,
    );
  }
  checkSize(store, size);
  checkType(store, contentType);
  const multipart = allowMultipart && needsMultipart(store, size);
  if (multipart) partPlan(store, size);
  else checkSinglePut(store, size);
  const delta =
    heldBytes({ ...row, replacing: { declaredSize: size } }) - heldBytes(row);
  if (delta > 0) {
    await reserve(ctx, store, row.tenant, row.owner, delta, 0, "bytes");
  } else if (delta < 0) {
    await adjust(ctx, store, row.tenant, row.owner, { bytes: delta });
  }

  const now = Date.now();
  const convex = store.adapter.uploadUrl !== undefined;
  const inPlace = !convex && row.componentKey !== true;
  const key = convex
    ? undefined
    : inPlace
      ? row.key
      : await freshKey(ctx, store, row, now);
  // The superseded replacement: its open multipart is aborted now; bytes its
  // single PUT may still write are deleted once that link has expired.
  const strays = [...(row.strays ?? [])];
  if (open?.uploadId !== undefined && open.key !== undefined) {
    strays.push({ key: open.key, uploadId: open.uploadId });
  } else if (open?.key !== undefined && !inPlace) {
    strays.push({
      key: open.key,
      after: open.startedAt + store.config.uploadTtl * 1000,
    });
  }
  const added = strays.slice(row.strays?.length ?? 0);
  const pendingExpiresAt = now + store.config.pendingTtl * 1000;
  await ctx.db.patch(row._id, {
    ...(inPlace ? { status: "replacing" as const } : {}),
    failure: undefined,
    ...(added.length > 0 ? { strays } : {}),
    replacing: {
      declaredSize: size,
      contentType,
      startedAt: now,
      pendingExpiresAt,
      ...(key === undefined ? {} : { key }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    },
  });
  await ctx.scheduler.runAt(pendingExpiresAt, internal.housekeeping.due, {
    id: row._id,
  });
  for (const stray of added) {
    await ctx.scheduler.runAt(stray.after ?? now, internal.housekeeping.due, {
      id: row._id,
    });
  }
  const headers = {
    contentType,
    ...(row.contentDisposition === undefined
      ? {}
      : { contentDisposition: row.contentDisposition }),
  };
  return { row, found, key, fresh: !inPlace, multipart, headers };
}

/**
 * Starts replacing a `ready` object, keeping its id (spec "Replacing an
 * object"), and returns where the new version goes: a single PUT (S3, for
 * the store's `uploadTtl`) or an upload URL (Convex). Report it sent with
 * `complete` and the row's id (the sweep settles it otherwise, after the
 * store's `pendingTtl`). Until the new version is verified the row serves
 * the old one.
 *
 * A component-chosen key (and every Convex object) gets the new version at
 * a fresh key, signed `If-None-Match: *` where the store honours it; on
 * verification the row moves to it and the old key is deleted, so a failed
 * replace leaves the old version intact. An app-chosen key is overwritten in
 * place (never conditional): the row is `replacing`, and if verification
 * fails it is `failed`, its previous version overwritten.
 *
 * Refused on an `immutable` store (`IMMUTABLE`), and while a replacement is
 * being verified (`NOT_READY`); one not yet reported is superseded (to a
 * new fresh key for a component key). The quota holds the larger of the old
 * and new sizes until the new one is verified. Past the multipart threshold
 * it starts from an action (`replaceFromAction`); here it throws
 * `CAPABILITY`, as `create` does.
 */
export const replace = mutation({
  args: vReplaceArgs,
  returns: v.object({ id: v.string(), target: vUploadTarget }),
  handler: async (ctx, args) => {
    const { row, found, key, fresh, headers } = await openReplacement(
      ctx,
      args,
      false,
    );
    const sign = await signer(ctx, found.config, found.store, row.tenant);
    return {
      id: row._id as unknown as ObjectId,
      target: await sign(key, headers, { size: args.size, fresh }),
    };
  },
});

/**
 * `replaceFromAction`'s transaction: a single-PUT or Convex replace is
 * opened and signed here; a multipart one is opened, and its parts are left
 * to the action.
 */
export const openReplace = internalMutation({
  args: vReplaceArgs,
  returns: v.union(
    v.object({ id: v.id("objects"), target: vUploadTarget }),
    v.object({
      id: v.id("objects"),
      key: v.string(),
      config: vRuntimeConfig,
      store: v.string(),
      tenant: v.optional(v.string()),
      contentDisposition: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, args) => {
    const { row, found, key, fresh, multipart, headers } =
      await openReplacement(ctx, args, true);
    if (!multipart) {
      const sign = await signer(ctx, found.config, found.store, row.tenant);
      return {
        id: row._id,
        target: await sign(key, headers, { size: args.size, fresh }),
      };
    }
    if (key === undefined) {
      throw new Error(`store "${row.store}": a multipart upload needs a key`);
    }
    return {
      id: row._id,
      key,
      config: found.config,
      store: found.store.name,
      ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
      ...(headers.contentDisposition === undefined
        ? {}
        : { contentDisposition: headers.contentDisposition }),
    };
  },
});

/**
 * `replace` from an action: past the store's multipart threshold the new
 * version goes multipart (the provider's upload started and every part
 * signed for `uploadTtl`, as `startMultipart` does); otherwise as `replace`.
 */
export const replaceFromAction = action({
  args: vReplaceArgs,
  returns: v.object({ id: v.string(), target: vUploadTarget }),
  handler: async (ctx, args): Promise<{ id: string; target: UploadTarget }> => {
    const opened = await ctx.runMutation(internal.uploads.openReplace, args);
    if ("target" in opened && opened.target !== undefined) {
      return { id: opened.id as unknown as ObjectId, target: opened.target };
    }
    const store = storeOf(opened.config, opened.store);
    const target = await signParts(ctx, {
      config: opened.config,
      store,
      id: opened.id,
      key: opened.key,
      contentType: args.contentType,
      size: args.size,
      ...(opened.tenant === undefined ? {} : { tenant: opened.tenant }),
      ...(opened.contentDisposition === undefined
        ? {}
        : { contentDisposition: opened.contentDisposition }),
    });
    return { id: opened.id as unknown as ObjectId, target };
  },
});

/**
 * The part size and count for an upload of `size` bytes: the store's
 * `partSize`, raised to the provider's minimum and until the parts fit
 * `maxParts`, and never above the provider's `maxPart`. Every part but the
 * last is the same size, which is what `equalParts` providers (R2) demand.
 * Throws `TOO_LARGE` only when `maxParts` parts of `maxPart` can't hold it.
 */
export function partPlan(
  store: NamedStore,
  size: number,
): { partSize: number; count: number } {
  const m = store.caps.multipart;
  if (m === false) throw capabilityError("multipart", "a multipart upload");
  const partSize = Math.min(
    m.maxPart,
    Math.max(store.config.partSize, m.minPart, Math.ceil(size / m.maxParts)),
  );
  if (Math.ceil(size / partSize) > m.maxParts) {
    throw new ObjectsError(
      "TOO_LARGE",
      `${size} bytes is over store "${store.name}"'s multipart limit of ${m.maxPart * m.maxParts}`,
    );
  }
  return { partSize, count: Math.max(1, Math.ceil(size / partSize)) };
}

/** `startMultipart`'s transaction: checks the upload and inserts its `pending` row. */
export const insertMultipart = internalMutation({
  args: vCreateArgs,
  returns: v.object({ id: v.id("objects"), key: v.string() }),
  handler: async (ctx, { config, store: name, ...input }) => {
    await recordConfig(ctx, config);
    const store = storeOf(config, name);
    partPlan(store, input.size);
    const { id, key } = await insertPending(ctx, config.hash, store, input);
    await reserve(ctx, store, input.tenant, input.owner, input.size);
    if (key === undefined) {
      throw new Error(`store "${name}": a multipart upload needs a key`);
    }
    return { id, key };
  },
});

/**
 * Records the open multipart upload on the row awaiting it at `key` (its
 * own upload, or its replacement); `false` if the row no longer awaits an
 * upload there (deleted, or the replacement superseded), for the action to
 * abort it.
 */
export const setUploadId = internalMutation({
  args: { id: v.id("objects"), key: v.string(), uploadId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { id, key, uploadId }) => {
    const row = await ctx.db.get(id);
    const upload = row === null ? null : awaited(row);
    if (row === null || upload === null || upload.key !== key) return false;
    if (row.replacing !== undefined && upload.replacement) {
      await ctx.db.patch(id, { replacing: { ...row.replacing, uploadId } });
    } else {
      await ctx.db.patch(id, { uploadId });
    }
    return true;
  },
});

/**
 * Starts the provider's multipart upload for a registered row's upload at
 * `key` and signs a PUT for every part, for the store's `uploadTtl` (part
 * URLs are upload links too). If the provider refuses, or the row no longer
 * awaits the upload, the upload is aborted and the row's upload rejected
 * (its quota released); if even the abort fails, the row keeps the
 * `uploadId` for a later cleanup.
 */
async function signParts(
  ctx: ActionCtx,
  job: {
    config: RuntimeConfig;
    store: NamedStore;
    id: Id<"objects">;
    key: string;
    tenant?: string;
    contentType: string;
    contentDisposition?: string;
    size: number;
  },
): Promise<UploadTarget> {
  const { config, store, id, key } = job;
  const { partSize, count } = partPlan(store, job.size);
  const now = Date.now();
  const ttl = store.config.uploadTtl;
  let secrets: string[] = [];
  let target: ReturnType<typeof resolveTarget> | undefined;
  let uploadId: string | undefined;
  const parts: { partNumber: number; url: string }[] = [];
  try {
    const creds = await requireForStore(
      ctx,
      config,
      store.name,
      job.tenant,
      "upload",
    );
    secrets = secretsOf(creds);
    target = resolveTarget(store.config, creds, store.name);
    const { cacheControl } = store.config;
    uploadId = await store.adapter.createMultipart({ target }, key, {
      contentType: job.contentType,
      ...(cacheControl === undefined ? {} : { cacheControl }),
      ...(job.contentDisposition === undefined
        ? {}
        : { contentDisposition: job.contentDisposition }),
    });
    const recorded = await ctx.runMutation(internal.uploads.setUploadId, {
      id,
      key,
      uploadId,
    });
    if (!recorded) {
      throw new ObjectsError(
        "NOT_FOUND",
        `object ${id} no longer awaits an upload at "${key}"`,
      );
    }
    for (let partNumber = 1; partNumber <= count; partNumber++) {
      const url = await store.adapter.presignPart(
        { target },
        key,
        uploadId,
        partNumber,
        { ttl, signedAt: now },
      );
      parts.push({ partNumber, url });
    }
  } catch (e) {
    const error = scrubError(e, secrets);
    let uploadOpen = false;
    if (uploadId !== undefined && target !== undefined) {
      try {
        await store.adapter.abortMultipart({ target }, key, uploadId);
      } catch {
        uploadOpen = true;
      }
    }
    const stage = uploadId === undefined ? "started" : "signed";
    await ctx.runMutation(internal.verify.reject, {
      id,
      key,
      reason: `the multipart upload could not be ${stage}: ${error.data.message}`,
      ...(uploadOpen ? { uploadOpen } : {}),
    });
    throw error;
  }
  return {
    kind: "multipart" as const,
    partSize,
    parts,
    expiresAt: now + ttl * 1000,
  };
}

/**
 * Starts a multipart upload: the `pending` row is inserted first (so no part
 * is ever signed for an unregistered key), then the provider's upload is
 * created, its id stored on the row, and a PUT signed for every part. If the
 * provider refuses to start, the row fails and its quota is released.
 */
export const startMultipart = action({
  args: vCreateArgs,
  returns: v.object({ id: v.string(), target: vUploadTarget }),
  handler: async (ctx, args): Promise<{ id: string; target: UploadTarget }> => {
    const { config, store: name, tenant } = args;
    const { id, key }: { id: Id<"objects">; key: string } =
      await ctx.runMutation(internal.uploads.insertMultipart, args);
    const target = await signParts(ctx, {
      config,
      store: storeOf(config, name),
      id,
      key,
      contentType: args.contentType,
      size: args.size,
      ...(tenant === undefined ? {} : { tenant }),
      ...(args.contentDisposition === undefined
        ? {}
        : { contentDisposition: args.contentDisposition }),
    });
    return { id: id as unknown as ObjectId, target };
  },
});

/**
 * Reports uploads as sent and queues their verification on the `verify`
 * pool, one job per id (at most 500 per call). A multipart upload passes its
 * part etags and a Convex upload its storage id (which becomes its key),
 * each with one id only. Every id must name a `pending` row or one with an
 * open replacement (`NOT_FOUND` otherwise); one already reported is not
 * queued again.
 */
export const complete = mutation({
  args: {
    config: vRuntimeConfig,
    ids: v.array(v.string()),
    parts: v.optional(vCompletedParts),
    storageId: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { config, ids, parts, storageId }) => {
    if (ids.length > MAX_BATCH) {
      throw new Error(
        `completeUpload takes at most ${MAX_BATCH} ids, got ${ids.length}: call it from an action to split a longer list`,
      );
    }
    const unique = [...new Set(ids)];
    if ((parts !== undefined || storageId !== undefined) && unique.length > 1) {
      throw new Error("parts and storageId go with one id only");
    }
    await recordConfig(ctx, config);
    const jobs: { id: Id<"objects">; parts?: CompletedParts }[] = [];
    for (const raw of unique) {
      const id = ctx.db.normalizeId("objects", raw);
      const row = id === null ? null : await ctx.db.get(id);
      const upload = row === null ? null : awaited(row);
      if (row === null || upload === null) {
        throw new ObjectsError(
          "NOT_FOUND",
          `no pending upload or replacement with id ${raw}`,
        );
      }
      // Already reported (a worker's retry): its verification is queued.
      if (upload.completedBy !== undefined) continue;
      const found = await configForRow(ctx, row);
      if (found === null) {
        throw new Error(
          `upload ${raw}: the config it was created under is missing`,
        );
      }
      const { store } = found;
      if (storageId !== undefined && !store.adapter.uploadUrl) {
        throw new Error(
          `upload ${raw} is in S3 store "${row.store}": a storageId is only for Convex stores`,
        );
      }
      if (upload.uploadId !== undefined && parts === undefined) {
        throw new Error(
          `upload ${raw} is multipart: complete it with its parts`,
        );
      }
      if (upload.uploadId === undefined && parts !== undefined) {
        throw new Error(`upload ${raw} is not multipart: it takes no parts`);
      }
      if (row.replacing !== undefined && upload.replacement) {
        const key = store.adapter.uploadUrl
          ? await checkStorageId(ctx, row, storageId, row.replacing.startedAt)
          : row.replacing.key;
        await ctx.db.patch(row._id, {
          replacing: {
            ...row.replacing,
            completedBy: "app",
            ...(key === undefined ? {} : { key }),
          },
        });
        jobs.push(
          parts === undefined ? { id: row._id } : { id: row._id, parts },
        );
        continue;
      }
      const patch: Partial<Doc<"objects">> = { completedBy: "app" };
      if (store.adapter.uploadUrl) {
        patch.key = await checkStorageId(ctx, row, storageId, row.createdAt);
      }
      await ctx.db.patch(row._id, patch);
      jobs.push(parts === undefined ? { id: row._id } : { id: row._id, parts });
    }
    await enqueueVerify(ctx, jobs);
    return null;
  },
});

/**
 * The storage id a Convex upload reports, checked to be a file of this
 * component that was stored after the upload was created (`since`) and that
 * no live row or open replacement in any Convex store holds: a caller can't
 * claim a file another upload stored, or one that predates its own.
 */
async function checkStorageId(
  ctx: MutationCtx,
  row: Doc<"objects">,
  storageId: string | undefined,
  since: number,
): Promise<string> {
  if (storageId === undefined) {
    throw new Error(
      `upload ${row._id} is in Convex store "${row.store}": complete it with its storageId`,
    );
  }
  const fileId = ctx.db.system.normalizeId("_storage", storageId);
  const file = fileId === null ? null : await ctx.db.system.get(fileId);
  if (file === null) {
    throw new ObjectsError("NOT_FOUND", `no Convex file with id ${storageId}`);
  }
  if (file._creationTime < since) {
    throw new ObjectsError(
      "KEY_INVALID",
      `Convex file ${storageId} was stored before upload ${row._id} was created`,
    );
  }
  // Every Convex store any recorded config declares: the config table holds
  // one row per distinct config, so this reads a handful of rows.
  const names = new Set<string>();
  for (const { config } of await ctx.db.query("config").collect()) {
    for (const [name, store] of Object.entries(config.stores)) {
      if (adapterKindOf(store) === "convex") names.add(name);
    }
  }
  for (const name of names) {
    if (await keyHeld(ctx, name, storageId)) {
      throw new ObjectsError(
        "KEY_TAKEN",
        `Convex file ${storageId} is already registered in store "${name}"`,
      );
    }
  }
  return storageId;
}
