import { v } from "convex/values";
import { filesOf } from "../providers/presets.js";
import { capabilityError } from "../providers/s3/errors.js";
import { assertStoreKey } from "../shared/keys.js";
import { checkLinkItems, checkNewLinkItem } from "../shared/linkStore.js";
import {
  MAX_BATCH,
  type ObjectId,
  ObjectsError,
  type UploadTarget,
} from "../shared/types.js";
import { checkExpiresAt } from "../shared/units.js";
import {
  checkNoType,
  checkPlainPut,
  checkSinglePut,
  checkSize,
  checkType,
  NO_TYPE,
  needsMultipart,
} from "../shared/uploadRules.js";
import {
  vCompletedParts,
  vRuntimeConfig,
  vUploadTarget,
} from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  action,
  internalMutation,
  type MutationCtx,
  mutation,
} from "./_generated/server.js";
import {
  appContext,
  configForRow,
  convexStores,
  type NamedStore,
  recordConfig,
  storeOf,
} from "./config.js";
import { sweepConvexWrites } from "./orphans.js";
import { keyHeld, keyHeldInFiles, resolveRef, rowsAtKey } from "./queries.js";
import { openReplacement } from "./replace.js";
import { isRetired } from "./retired.js";
import { partPlan, type Signer, signer, signParts } from "./uploadChecks.js";
import { reserve } from "./usage.js";
import { awaited, type CompletedParts, enqueueVerify } from "./verify.js";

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
  assertStoreKey(store, key);
  // Global per (store, key), across tenants: tenants sharing a bucket share
  // its keys, so a second tenant's upload to a key another holds would
  // overwrite the same physical object. Reads by key are tenant-scoped
  // (`resolveRef`); taking a key is not.
  const rows = await rowsAtKey(ctx, store.name, key);
  // On an immutable store a key is never reused, tombstones included and
  // after its last row is purged (`retiredKeys`), so a CDN-cached object
  // never changes under its URL. An open replacement's key is held as a
  // live row's is.
  const taken =
    (store.config.immutable &&
      (rows.length > 0 || (await isRetired(ctx, store.name, key)))) ||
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
  /** Left out only by a `plainPut` upload: the stored type is recorded at verification. */
  contentType?: string;
  size?: number;
  key?: string;
  metadata?: Record<string, unknown>;
  expiresAt?: number;
  contentDisposition?: string;
  /** A single-PUT link to the key is signed with the row (`linkIssuedAt`). */
  link?: boolean;
  /** The link signs only `host` (`plainPut`): recorded, so a re-signed link is too. */
  plain?: boolean;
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
  checkExpiresAt(input.expiresAt);
  checkSize(store, input.size);
  if (input.contentType === undefined) checkNoType(store);
  else checkType(store, input.contentType);
  if (input.contentDisposition !== undefined && !store.caps.storedHeaders) {
    throw capabilityError(
      "storedHeaders",
      "an object's own Content-Disposition",
    );
  }
  const fresh =
    input.key === undefined || (await checkAppKey(ctx, store, input.key));
  // An upload, put, copy or create-from-URL into Convex storage.
  await sweepConvexWrites(ctx, store.config);

  const now = Date.now();
  const pendingExpiresAt = now + store.config.pendingTtl * 1000;
  const id = await ctx.db.insert("objects", {
    store: store.name,
    owner: input.owner,
    status: "pending",
    origin: "upload",
    configHash,
    createdAt: now,
    pendingExpiresAt,
    ...(input.contentType === undefined
      ? {}
      : { contentType: input.contentType }),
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
    ...(input.link === true ? { linkIssuedAt: now } : {}),
    ...(input.plain === true ? { plainLink: true as const } : {}),
    ...(input.key === undefined ? { componentKey: true } : {}),
  });
  let key = input.key;
  // Every S3 store keys by `keyPrefix + id` by default (`appKeys: false` only
  // refuses app-chosen keys); a Convex row's key is its storage id, known on
  // completion.
  if (key === undefined && filesOf(store.config) === "s3") {
    key = store.config.keyPrefix + id;
    await ctx.db.patch(id, { key });
  }
  await ctx.scheduler.runAt(pendingExpiresAt, internal.housekeeping.due, {
    id,
  });
  return key === undefined ? { id, fresh } : { id, key, fresh };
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
 * `create`'s arguments. `plainPut` (a link signing only `host`) is the one
 * upload that never goes multipart, so `startMultipart` and `insertMultipart`
 * keep `vCreateArgs` and don't take it.
 */
const vCreateOneArgs = {
  ...vCreateArgs,
  contentType: v.optional(v.string()),
  plainPut: v.optional(v.boolean()),
};

/**
 * Registers one upload as `pending` and returns where to send its bytes, in
 * one transaction. Single PUTs and Convex uploads only: past the store's
 * multipart threshold the upload starts from an action (`startMultipart`).
 * With `plainPut` the link signs only `host`, and a multipart-sized upload
 * throws `CAPABILITY plainPut` whatever the caller.
 */
export const create = mutation({
  args: vCreateOneArgs,
  returns: v.object({ id: v.string(), target: vUploadTarget }),
  handler: async (ctx, { config, store: name, plainPut, ...input }) => {
    await recordConfig(ctx, config);
    const store = storeOf(config, name);
    checkExpiresAt(input.expiresAt);
    if (input.contentType === undefined && !plainPut) throw new Error(NO_TYPE);
    if (plainPut) {
      checkSize(store, input.size);
      checkPlainPut(store, input.size, input.contentDisposition);
    }
    // Any throw below rolls the whole transaction back, row included.
    const { id, key, fresh } = await insertPending(ctx, config.hash, store, {
      ...input,
      link: filesOf(store.config) === "s3",
      ...(plainPut ? { plain: true } : {}),
    });
    checkSinglePut(store, input.size);
    await reserve(ctx, store, input.tenant, input.owner, input.size);
    const sign = await signer(ctx, config, store, input.tenant);
    return {
      id: id as unknown as ObjectId,
      target: await sign(key, input, {
        size: input.size,
        fresh,
        ...(plainPut ? { plain: true } : {}),
      }),
    };
  },
});

/**
 * Registers many uploads to app-chosen keys (a worker's hour of part files)
 * and signs a PUT for each, in one transaction of at most 500 (the client's
 * `uploadLinks` splits bigger lists across mutations when called from an
 * action). `size` may be left out only on a store without a quota. With
 * `plainPut` every link signs only `host`. Each item may set its object's
 * `expiresAt`. Every refusal the config alone decides comes first
 * (`checkLinkItems`, which the client also runs over a long list before
 * splitting it), then those that read what is stored.
 *
 * With `overwrite`, an item whose key (for `tenant`) holds a `ready` object
 * of `owner` at an app-chosen key, with no replacement open, becomes a
 * replace of that object (`openReplacement`, in place, keeping its id; the
 * item's `expiresAt` as `replace`'s, its `size` required); every other item
 * registers as without it, so a key held otherwise is still `KEY_TAKEN`.
 * New items are counted in the quota once, together; a replaced one
 * reserves only its byte delta. Refused on an `immutable` store and with
 * `plainPut`. A key named twice in one batch is `KEY_TAKEN`.
 */
export const createBatch = mutation({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    owner: v.string(),
    tenant: v.optional(v.string()),
    plainPut: v.optional(v.boolean()),
    overwrite: v.optional(v.boolean()),
    items: v.array(
      v.object({
        key: v.string(),
        contentType: v.optional(v.string()),
        size: v.optional(v.number()),
        expiresAt: v.optional(v.number()),
      }),
    ),
  },
  returns: v.object({
    ids: v.array(v.string()),
    targets: v.array(vUploadTarget),
  }),
  handler: async (
    ctx,
    { config, store: name, owner, tenant, plainPut, overwrite, items },
  ) => {
    if (items.length > MAX_BATCH) {
      throw new Error(
        `createBatch takes at most ${MAX_BATCH} items, got ${items.length}: call uploadLinks from an action to split a longer list`,
      );
    }
    await recordConfig(ctx, config);
    const store = storeOf(config, name);
    // Every refusal the config alone decides, before anything stored is
    // read: the client runs the same on a long list before splitting it.
    checkLinkItems(store, items, { overwrite, plainPut });
    // Read-only pre-pass: which items replace an object of the owner's.
    const replaces = new Map<number, Doc<"objects">>();
    for (const [i, item] of overwrite ? items.entries() : []) {
      const row = await resolveRef(ctx, {
        store: name,
        key: item.key,
        ...(tenant === undefined ? {} : { tenant }),
      });
      // `openReplacement` checks no owner: the batch does.
      if (
        row === null ||
        row.owner !== owner ||
        row.status !== "ready" ||
        row.replacing !== undefined ||
        row.componentKey === true
      ) {
        continue;
      }
      if (item.size === undefined) {
        throw new Error(
          `item "${item.key}" overwrites an object, so it needs its size`,
        );
      }
      replaces.set(i, row);
    }
    let bytes = 0;
    let count = 0;
    for (const [i, item] of items.entries()) {
      if (replaces.has(i)) continue;
      // With overwrite an item's own rules wait until it is known to be
      // new; without, `checkLinkItems` has checked them.
      if (overwrite) checkNewLinkItem(store, item, plainPut);
      bytes += item.size ?? 0;
      count++;
    }
    // An empty batch still checks the owner's count, as in 0.2.1; a batch
    // of replaces only reserves nothing here (each reserves its bytes).
    if (count > 0 || items.length === 0) {
      await reserve(ctx, store, tenant, owner, bytes, count);
    }
    const sign = await signer(ctx, config, store, tenant);
    // A replaced object is signed under the config it was created under.
    const signers = new Map<string, Signer>();
    const ids: ObjectId[] = [];
    const targets: UploadTarget[] = [];
    for (const [i, item] of items.entries()) {
      const row = replaces.get(i);
      if (row !== undefined) {
        const opened = await openReplacement(
          ctx,
          {
            config,
            ref: row._id,
            contentType: item.contentType as string,
            size: item.size as number,
            ...(item.expiresAt === undefined
              ? {}
              : { expiresAt: item.expiresAt }),
          },
          "link",
        );
        const hash = opened.found.config.hash;
        let own = signers.get(hash);
        if (own === undefined) {
          own = await signer(
            ctx,
            opened.found.config,
            opened.found.store,
            opened.row.tenant,
          );
          signers.set(hash, own);
        }
        ids.push(row._id as unknown as ObjectId);
        targets.push(
          await own(opened.key, opened.headers, {
            size: item.size as number,
            fresh: opened.fresh,
          }),
        );
        continue;
      }
      const { id, key, fresh } = await insertPending(ctx, config.hash, store, {
        owner,
        ...(item.contentType === undefined
          ? {}
          : { contentType: item.contentType }),
        key: item.key,
        link: true,
        ...(plainPut ? { plain: true } : {}),
        ...(tenant === undefined ? {} : { tenant }),
        ...(item.size === undefined ? {} : { size: item.size }),
        ...(item.expiresAt === undefined ? {} : { expiresAt: item.expiresAt }),
      });
      ids.push(id as unknown as ObjectId);
      targets.push(
        await sign(key, item, {
          ...(item.size === undefined ? {} : { size: item.size }),
          fresh,
          ...(plainPut ? { plain: true } : {}),
        }),
      );
    }
    return { ids, targets };
  },
});

/**
 * A fresh target for an open upload (`pending`, not yet reported, not
 * multipart), of the owner and tenant given: the same key, declared type
 * and size, and the same kind of link as the first.
 */
export const uploadTarget = mutation({
  args: {
    config: vRuntimeConfig,
    id: v.string(),
    owner: v.string(),
    tenant: v.optional(v.string()),
  },
  returns: vUploadTarget,
  handler: async (ctx, { config, id: raw, owner, tenant }) => {
    await recordConfig(ctx, config);
    const id = ctx.db.normalizeId("objects", raw);
    const row = id === null ? null : await ctx.db.get(id);
    // Matched exactly, as key lookups are: no tenant finds only tenantless
    // uploads, and another owner's or tenant's upload reads as unknown.
    if (
      row === null ||
      row.owner !== owner ||
      row.tenant !== tenant ||
      row.movedTo !== undefined
    ) {
      throw new ObjectsError(
        "NOT_FOUND",
        `no upload with id ${raw} of this owner and tenant`,
      );
    }
    if (row.status !== "pending") {
      throw new ObjectsError(
        "NOT_READY",
        `object ${raw} is ${row.status}: only a pending upload can be re-signed`,
      );
    }
    if (row.origin !== "upload") {
      throw new ObjectsError(
        "NOT_READY",
        `object ${raw} was not made by an upload link (origin ${row.origin}): only an upload can be re-signed`,
      );
    }
    if (row.completedBy !== undefined || row.verifyWorkId !== undefined) {
      throw new ObjectsError(
        "NOT_READY",
        `upload ${raw} has been reported: it is being verified`,
      );
    }
    const found = await configForRow(ctx, row);
    if (found === null) {
      throw new Error(
        `upload ${raw}: the config it was created under is missing`,
      );
    }
    const { store } = found;
    // `startMultipart` inserts the row before it stores the `uploadId`, so
    // the size decides too.
    if (
      row.uploadId !== undefined ||
      (row.declaredSize !== undefined &&
        needsMultipart(store, row.declaredSize))
    ) {
      throw capabilityError("multipart", "re-signing a multipart upload");
    }
    // Re-signing never keeps an upload open past its own `pendingTtl`
    // from creation: the quota and the key it holds are bounded.
    const now = Date.now();
    if (now > row.createdAt + store.config.pendingTtl * 1000) {
      throw new ObjectsError(
        "NOT_READY",
        `upload ${raw} is past its pendingTtl: start a new upload`,
      );
    }
    const s3 = filesOf(store.config) === "s3";
    const pendingExpiresAt = Math.max(
      row.pendingExpiresAt ?? now,
      now + store.config.uploadTtl * 1000,
    );
    await ctx.db.patch(row._id, {
      ...(s3 ? { linkIssuedAt: now } : {}),
      pendingExpiresAt,
    });
    // The sweep scheduled for the old expiry finds the new one and returns
    // without rescheduling: schedule it for the new one.
    if (pendingExpiresAt !== row.pendingExpiresAt) {
      await ctx.scheduler.runAt(pendingExpiresAt, internal.housekeeping.due, {
        id: row._id,
      });
    }
    const fresh =
      row.componentKey === true ||
      (row.key !== undefined &&
        (await rowsAtKey(ctx, row.store, row.key)).every(
          (r) => r._id === row._id,
        ));
    const sign = await signer(ctx, found.config, store, row.tenant);
    return await sign(
      row.key,
      {
        ...(row.contentType === undefined
          ? {}
          : { contentType: row.contentType }),
        ...(row.contentDisposition === undefined
          ? {}
          : { contentDisposition: row.contentDisposition }),
      },
      {
        ...(row.declaredSize === undefined ? {} : { size: row.declaredSize }),
        fresh,
        ...(row.plainLink === true ? { plain: true } : {}),
      },
    );
  },
});

/** `startMultipart`'s transaction: checks the upload and inserts its `pending` row. */
export const insertMultipart = internalMutation({
  args: vCreateArgs,
  returns: v.object({ id: v.id("objects"), key: v.string() }),
  handler: async (ctx, { config, store: name, ...input }) => {
    await recordConfig(ctx, config);
    const store = storeOf(config, name);
    checkExpiresAt(input.expiresAt);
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
 * own upload, or its replacement `attempt`); `false` if the row no longer
 * awaits that upload (deleted, or the replacement superseded, even at the
 * same key), for the action to abort it.
 */
export const setUploadId = internalMutation({
  args: {
    id: v.id("objects"),
    key: v.string(),
    uploadId: v.string(),
    attempt: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: async (ctx, { id, key, uploadId, attempt }) => {
    const row = await ctx.db.get(id);
    const upload = row === null ? null : awaited(row);
    if (row === null || upload === null || upload.key !== key) return false;
    // A replacement superseded at the same key (in place) is another attempt.
    if (upload.replacement && row.replacing?.attempt !== attempt) return false;
    if (row.replacing !== undefined && upload.replacement) {
      await ctx.db.patch(id, { replacing: { ...row.replacing, uploadId } });
    } else {
      await ctx.db.patch(id, { uploadId });
    }
    return true;
  },
});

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
      // A pending row a server write, copy or URL transfer opened awaits
      // the component's own write, never a caller's: on an app store, a
      // storage id named for it would be taken for a file the component
      // wrote, and deleted with it.
      if (
        row === null ||
        upload === null ||
        (!upload.replacement && row.origin !== "upload")
      ) {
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
          ? await checkStorageId(
              ctx,
              row,
              store,
              storageId,
              row.replacing.startedAt,
            )
          : row.replacing.key;
        await ctx.db.patch(row._id, {
          replacing: {
            ...row.replacing,
            completedBy: "app",
            ...(key === undefined ? {} : { key }),
            // Any file of the app's: never the component's to delete.
            ...(filesOf(store.config) === "app"
              ? { callerNamed: true as const }
              : {}),
          },
        });
        jobs.push(
          parts === undefined ? { id: row._id } : { id: row._id, parts },
        );
        continue;
      }
      const patch: Partial<Doc<"objects">> = { completedBy: "app" };
      if (store.adapter.uploadUrl) {
        patch.key = await checkStorageId(
          ctx,
          row,
          store,
          storageId,
          row.createdAt,
        );
      }
      await ctx.db.patch(row._id, patch);
      jobs.push(parts === undefined ? { id: row._id } : { id: row._id, parts });
    }
    await enqueueVerify(ctx, jobs);
    return null;
  },
});

/**
 * The storage id a Convex upload reports, checked to be a file of the
 * store's storage (the component's, or the app's) that was stored after the
 * upload was created (`since`) and that no live row or open replacement in
 * any store over that storage holds: a caller can't claim a file another
 * upload stored, or one that predates its own.
 */
async function checkStorageId(
  ctx: MutationCtx,
  row: Doc<"objects">,
  store: NamedStore,
  storageId: string | undefined,
  since: number,
): Promise<string> {
  if (storageId === undefined) {
    throw new Error(
      `upload ${row._id} is in Convex store "${row.store}": complete it with its storageId`,
    );
  }
  if (filesOf(store.config) === "app") {
    return await checkAppFile(ctx, row, store, storageId, since);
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
  for (const name of (await convexStores(ctx)).keys()) {
    if (await keyHeld(ctx, name, storageId)) {
      throw new ObjectsError(
        "KEY_TAKEN",
        `Convex file ${storageId} is already registered in store "${name}"`,
      );
    }
  }
  return storageId;
}

/** `checkStorageId` on an app store: the file is read through the app's `fileMeta`, and held against every app store. */
async function checkAppFile(
  ctx: MutationCtx,
  row: Doc<"objects">,
  store: NamedStore,
  storageId: string,
  since: number,
): Promise<string> {
  const meta = await store.adapter.head(appContext(ctx, store), storageId);
  if (meta === null) {
    throw new ObjectsError(
      "NOT_FOUND",
      `no file with id ${storageId} in the app's storage`,
    );
  }
  if (meta.lastModified < since) {
    throw new ObjectsError(
      "KEY_INVALID",
      `the app's file ${storageId} was stored before upload ${row._id} was created`,
    );
  }
  if (await keyHeldInFiles(ctx, store, storageId)) {
    throw new ObjectsError(
      "KEY_TAKEN",
      `the app's file ${storageId} is already registered in an app store`,
    );
  }
  return storageId;
}
