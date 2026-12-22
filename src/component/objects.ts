import { vOnCompleteArgs } from "@convex-dev/workpool";
import { v } from "convex/values";
import { filesOf } from "../providers/presets.js";
import { adapterFor } from "../providers/registry.js";
import { capabilityError } from "../providers/s3/errors.js";
import { ObjectsError, type ObjectsErrorData } from "../shared/types.js";
import { checkExpiresAt } from "../shared/units.js";
import {
  checkNoType,
  checkSize,
  checkType,
  checkTypeLength,
  essence,
  validContentType,
} from "../shared/uploadRules.js";
import {
  vObjectRef,
  vRuntimeConfig,
  vStoreConfig,
} from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
} from "./_generated/server.js";
import { appContext, configForRow, recordConfig, storeOf } from "./config.js";
import { scrubError, secretsOf } from "./credentials.js";
import { enqueueClean } from "./deletes.js";
import { assertAppFileFree, resolveRef } from "./queries.js";
import { refuseWhileRetyping } from "./uploadChecks.js";
import { reserve } from "./usage.js";
import { adapterContext, RETRY, verifyPool } from "./verify.js";

/**
 * Registers a file already in the app's own storage, under its storage id,
 * as an adopted `ready` object (`app` stores only), its size, hash, type
 * and creation time the file's own. Everything is checked before anything is
 * written, in this order: the store (`NOT_FOUND`), that it is an `app` store
 * (`CAPABILITY register`), `expiresAt`, that the file exists (`NOT_FOUND`),
 * that it is free as adoption judges it (`KEY_TAKEN`, `assertAppFileFree`:
 * no app store holds its id, and on an `immutable` store no row of the
 * store, a tombstone included, is at it, nor was it retired), its size
 * (`TOO_LARGE`), its type as verification judges a stored one
 * (`TYPE_REFUSED`: `accept` applies to a valid type, a file with none or a
 * malformed one counts as typeless), then the quota (`QUOTA`). A refusal
 * never deletes the file. No
 * `onUploaded` runs and `expireAfter` doesn't apply: only `expiresAt` expires it.
 */
export const register = mutation({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    key: v.string(),
    owner: v.string(),
    tenant: v.optional(v.string()),
    metadata: v.optional(v.record(v.string(), v.any())),
    expiresAt: v.optional(v.number()),
  },
  returns: v.string(),
  handler: async (
    ctx,
    { config, store: name, key, owner, tenant, metadata, expiresAt },
  ) => {
    await recordConfig(ctx, config);
    const store = storeOf(config, name);
    if (filesOf(store.config) !== "app") {
      throw capabilityError("register", "registering an existing file");
    }
    checkExpiresAt(expiresAt);
    const meta = await store.adapter.head(appContext(ctx, store), key);
    if (meta === null) {
      throw new ObjectsError(
        "NOT_FOUND",
        `no file with id ${key} in the app's storage`,
      );
    }
    await assertAppFileFree(ctx, store, key);
    checkSize(store, meta.size);
    const stored =
      meta.contentType !== undefined && validContentType(meta.contentType)
        ? meta.contentType
        : undefined;
    if (stored === undefined) checkNoType(store);
    else checkType(store, stored);
    await reserve(ctx, store, tenant, owner, meta.size, 1);
    const id = await ctx.db.insert("objects", {
      store: name,
      key,
      owner,
      status: "ready",
      origin: "adopted",
      componentKey: true,
      size: meta.size,
      etag: meta.etag,
      configHash: config.hash,
      createdAt: Date.now(),
      readyAt: meta.lastModified,
      ...(tenant === undefined ? {} : { tenant }),
      ...(stored === undefined ? {} : { contentType: stored }),
      ...(metadata === undefined ? {} : { metadata }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    });
    if (expiresAt !== undefined) {
      await ctx.scheduler.runAt(expiresAt, internal.housekeeping.due, { id });
    }
    return id;
  },
});

/**
 * Updates a `ready` object's app metadata (replaced whole), its expiry
 * (`expiresAt`, `null` to clear it; `housekeeping.due` runs then) and its
 * content type. Metadata and expiry live in the register only. A new content type must be one
 * the store accepts, and is written on the provider by a server-side copy
 * of the object onto itself with its metadata replaced (`REPLACE`, carrying
 * the store's `cacheControl`), queued on the `verify` pool; the row takes
 * the new type once the copy succeeds, or records why in `failure`. A type
 * change needs `serverSideCopy` (Convex storage has none), is refused on an
 * `immutable` store (`IMMUTABLE`: a CDN may hold the old headers) and on an
 * object with its own `Content-Disposition` (a `REPLACE` would drop it).
 * While one type change is queued or running (`retyping`), another is
 * refused (`NOT_READY`), so two copies never race to leave the row with
 * one type and the provider with the other; passing the type already on
 * its way is no change, and a metadata-only update goes ahead.
 */
export const updateMetadata = mutation({
  args: {
    config: vRuntimeConfig,
    ref: vObjectRef,
    metadata: v.optional(v.record(v.string(), v.any())),
    contentType: v.optional(v.string()),
    expiresAt: v.optional(v.union(v.number(), v.null())),
  },
  returns: v.null(),
  handler: async (ctx, { config, ref, metadata, contentType, expiresAt }) => {
    await recordConfig(ctx, config);
    checkExpiresAt(expiresAt);
    if (contentType !== undefined) checkTypeLength(contentType);
    const row = await resolveRef(ctx, ref);
    if (row === null) {
      throw new ObjectsError("NOT_FOUND", "no object registered there");
    }
    if (row.status !== "ready" || row.replacing !== undefined) {
      throw new ObjectsError(
        "NOT_READY",
        `object ${row._id} is ${row.replacing ? "being replaced" : row.status}: only a ready object's metadata can change`,
      );
    }
    const found = await configForRow(ctx, row);
    if (found === null) {
      throw new Error(
        `object ${row._id}: the config it was created under is missing`,
      );
    }
    const { store } = found;
    // The type the row will have: the one on its way, if a change is queued.
    const current = row.retyping?.contentType ?? row.contentType ?? "";
    const retype =
      contentType !== undefined && essence(contentType) !== essence(current);
    if (retype) refuseWhileRetyping(row);
    if (retype) {
      if (store.config.immutable) {
        throw new ObjectsError(
          "IMMUTABLE",
          `store "${store.name}" is immutable: its objects' content type can't change`,
        );
      }
      if (!store.caps.serverSideCopy) {
        throw capabilityError(
          "serverSideCopy",
          "changing an object's content type",
        );
      }
      if (row.contentDisposition !== undefined) {
        throw new Error(
          `object ${row._id} has its own Content-Disposition, which changing its content type would drop`,
        );
      }
      checkType(store, contentType);
    }
    // An expiry already past deletes the object at once: a type change
    // copied onto the key meanwhile could land after the provider delete.
    const expiring = typeof expiresAt === "number" && expiresAt <= Date.now();
    if (retype && !expiring) {
      const workId = await verifyPool.enqueueAction(
        ctx,
        internal.objects.retype,
        { id: row._id, contentType },
        {
          retry: RETRY,
          onComplete: internal.objects.retypeFinished,
          context: { id: row._id },
        },
      );
      await ctx.db.patch(row._id, { retyping: { contentType, workId } });
    }
    if (metadata !== undefined) await ctx.db.patch(row._id, { metadata });
    if (expiresAt !== undefined && expiresAt !== row.expiresAt) {
      await ctx.db.patch(row._id, { expiresAt: expiresAt ?? undefined });
      // A `due` scheduled for an earlier expiry finds this one and does
      // nothing; a time already past deletes the object at once.
      if (expiresAt !== null) {
        await ctx.scheduler.runAt(expiresAt, internal.housekeeping.due, {
          id: row._id,
        });
      }
    }
    return null;
  },
});

/** What a type change needs of a ready row, with its store's config; `null` otherwise. */
export const retypeTarget = internalQuery({
  args: { id: v.id("objects") },
  returns: v.union(
    v.null(),
    v.object({
      store: v.string(),
      key: v.string(),
      etag: v.optional(v.string()),
      tenant: v.optional(v.string()),
      storeConfig: vStoreConfig,
      credentialsHandle: v.string(),
    }),
  ),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row?.status !== "ready" || row.key === undefined) return null;
    const found = await configForRow(ctx, row);
    if (found === null) return null;
    return {
      store: row.store,
      key: row.key,
      ...(row.etag === undefined ? {} : { etag: row.etag }),
      ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
      storeConfig: found.store.config,
      credentialsHandle: found.config.credentialsHandle,
    };
  },
});

/** Copies the object onto itself with the new type (and the store's `cacheControl`). */
export const retype = internalAction({
  args: { id: v.id("objects"), contentType: v.string() },
  returns: v.null(),
  handler: async (ctx, { id, contentType }) => {
    const job = await ctx.runQuery(internal.objects.retypeTarget, { id });
    if (job === null) return null;
    const { storeConfig, key } = job;
    const adapter = adapterFor(storeConfig);
    let secrets: string[] = [];
    try {
      const actx = await adapterContext(ctx, job, "copy", (c) => {
        secrets = secretsOf(c);
      });
      const { cacheControl } = storeConfig;
      const { etag } = await adapter.copy(actx, key, key, {
        contentType,
        ...(cacheControl === undefined ? {} : { cacheControl }),
      });
      await ctx.runMutation(internal.objects.retyped, {
        id,
        key,
        contentType,
        etag,
        ...(job.etag === undefined ? {} : { expected: job.etag }),
      });
      return null;
    } catch (e) {
      throw scrubError(e, secrets);
    }
  },
});

/**
 * The copy succeeded: the row takes the new type and etag, if it still
 * holds that key at the version the copy started from (`expected`, its etag
 * then); a row that moved on in between (replaced, retyped) is left alone.
 */
export const retyped = internalMutation({
  args: {
    id: v.id("objects"),
    key: v.string(),
    contentType: v.string(),
    etag: v.string(),
    expected: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { id, key, contentType, etag, expected }) => {
    const row = await ctx.db.get(id);
    if (row?.status !== "ready" || row.key !== key) return null;
    if (row.etag !== expected) return null;
    await ctx.db.patch(id, { contentType, etag, failure: undefined });
    return null;
  },
});

/**
 * A type change ended, whatever the outcome: the row's `retyping` marker
 * clears (if it is still this job's), so another change may start. A row
 * deleted meanwhile (`deleting`) gets its provider delete now: it waited
 * for the self-copy, which could have written the key again after it. One
 * whose retries ran out, or that was canceled, records why on a ready
 * row; its type is unchanged.
 */
export const retypeFinished = internalMutation({
  args: vOnCompleteArgs(v.object({ id: v.id("objects") })),
  returns: v.null(),
  handler: async (ctx, { workId, context, result }) => {
    const row = await ctx.db.get(context.id);
    if (row === null) return null;
    if (row.retyping?.workId === workId) {
      await ctx.db.patch(row._id, { retyping: undefined });
      if (row.status === "deleting") await enqueueClean(ctx, row._id);
    }
    if (result.kind === "success" || row.status !== "ready") return null;
    const data =
      result.kind === "failed"
        ? (result.errorData as Partial<ObjectsErrorData> | undefined)
        : undefined;
    const why =
      result.kind === "canceled"
        ? "it was canceled"
        : typeof data?.message === "string"
          ? data.message
          : result.error;
    await ctx.db.patch(row._id, {
      failure: `the content type change failed: ${why}`,
    });
    return null;
  },
});
