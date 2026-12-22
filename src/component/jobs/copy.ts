import { v } from "convex/values";
import { capabilityError } from "../../providers/s3/errors.js";
import { assertWellFormedPrefix, keyUnderPrefix } from "../../shared/keys.js";
import { type ObjectRef, ObjectsError } from "../../shared/types.js";
import { checkSize, checkType } from "../../shared/uploadRules.js";
import { vObjectRef, vRuntimeConfig } from "../../shared/validators.js";
import { internal } from "../_generated/api.js";
import type { Doc, Id } from "../_generated/dataModel.js";
import {
  internalMutation,
  type MutationCtx,
  mutation,
} from "../_generated/server.js";
import {
  assertWholeStore,
  type NamedStore,
  recordConfig,
  storeOf,
} from "../config.js";
import { resolveRef } from "../queries.js";
import { refuseWhileRetyping } from "../uploadChecks.js";
import { insertPending, type PendingInput } from "../uploads.js";
import { reserve } from "../usage.js";
import {
  advance,
  createJob,
  enqueueStep,
  insertItem,
  registerPage,
} from "./jobs.js";
import { typeOf } from "./sides.js";
import { MAX_SERVER_COPY } from "./transfer.js";

/**
 * Copy and move as jobs (spec "Cross-store copy and move"): starting one,
 * and reading a prefix copy's objects a page at a time. A copy registers a
 * new object at the destination (`origin: "copy"`); a move writes the
 * destination as a new row too, verifies it, then repoints the object to it
 * (`move.ts`), so its id never changes. Their pool steps are in `steps.ts`.
 */

/** Rows a paged copy reads per page. */
export const PAGE = 100;

/** A prefix copy's source: the registered objects under `prefix` whose tenant is `tenant` (none: tenantless ones only). */
export type PrefixSource = { store: string; prefix: string; tenant?: string };

export type CopyParams = {
  from: ObjectRef | string | PrefixSource;
  /** `key` and `contentType` only for a one-object copy (`key` not with `keyPrefix`). */
  to: { store: string; keyPrefix?: string; key?: string; contentType?: string };
  owner?: string;
};

export const isPrefix = (from: CopyParams["from"]): from is PrefixSource =>
  typeof from === "object" && "prefix" in from;

const describe = (ref: ObjectRef | string) =>
  typeof ref === "string"
    ? `id ${ref}`
    : `key "${ref.key}" in store "${ref.store}"`;

/** The ready object a single-object job starts from, or throws. */
export async function readyRow(
  ctx: MutationCtx,
  ref: ObjectRef | string,
): Promise<Doc<"objects"> & { key: string }> {
  const row = await resolveRef(ctx, ref);
  if (row === null) {
    throw new ObjectsError("NOT_FOUND", `no object at ${describe(ref)}`);
  }
  if (row.status !== "ready" || row.key === undefined) {
    throw new ObjectsError(
      "NOT_READY",
      `object ${row._id} is ${row.status}: only a ready object can be transferred`,
    );
  }
  return row as Doc<"objects"> & { key: string };
}

/**
 * Whether a same-store prefix copy's destination keys can fall in the
 * source range (`prefix`), where a later page would read them again. With
 * `to.keyPrefix` the destination keys are exactly those under it, so the
 * two ranges meet when one prefix starts the other. Component keys are the
 * store's `keyPrefix` plus an id (Convex ids, and storage ids, are
 * `[0-9a-z]`), which meet the range only if the rest of `prefix` could
 * start an id.
 */
export function rereads(
  prefix: string,
  to: { keyPrefix?: string },
  dest: NamedStore,
): boolean {
  if (to.keyPrefix !== undefined) {
    return to.keyPrefix.startsWith(prefix) || prefix.startsWith(to.keyPrefix);
  }
  const base = dest.config.keyPrefix;
  if (base.startsWith(prefix)) return true;
  return (
    prefix.startsWith(base) && /^[0-9a-z]*$/.test(prefix.slice(base.length))
  );
}

/**
 * Throws `NOT_READY` while a replacement or a content type change is open
 * on the object: its bytes, or its type, would be neither version.
 */
export function refuseChanging(row: Doc<"objects">): void {
  if (row.status === "replacing" || row.replacing !== undefined) {
    throw new ObjectsError("NOT_READY", `object ${row._id} is being replaced`);
  }
  refuseWhileRetyping(row);
}

/**
 * Throws at the call when `dest` can't take `row` (one object, its size
 * known): its limits, accepted types and stored headers, as `begin` checks
 * again, and a size past what one write can carry into a store without
 * multipart (a server-side copy aside, which may yet apply). A key copy's
 * type is checked as its destination is registered, at the call too.
 */
function checkFits(
  dest: NamedStore,
  row: Doc<"objects">,
  to: CopyParams["to"],
  /** What the refusals name: `copying` (0.2.1's text) or `moving`. */
  verb: "copying" | "moving",
): void {
  checkSize(dest, row.size);
  if (to.key === undefined) checkType(dest, to.contentType ?? typeOf(row));
  if (row.contentDisposition !== undefined && !dest.caps.storedHeaders) {
    throw capabilityError(
      "storedHeaders",
      `${verb} an object's own Content-Disposition`,
    );
  }
  const { caps } = dest;
  const ceiling = Math.max(
    caps.maxSinglePut,
    caps.serverSideCopy ? MAX_SERVER_COPY : 0,
  );
  if (caps.multipart === false && (row.size ?? 0) > ceiling) {
    throw capabilityError(
      "multipart",
      `${verb} ${row.size} bytes into store "${dest.name}" (over its single-upload limit of ${caps.maxSinglePut})`,
    );
  }
}

/**
 * Throws `TYPE_REFUSED` when a key copy of an object without a type, given
 * none, can't stay type-less in `dest`: a store with `accept` takes only a
 * type it can check, and a store's `cacheControl` or the object's own
 * disposition are written by a metadata replace, which sets a type too.
 */
function checkTypeless(
  dest: NamedStore,
  row: Doc<"objects">,
  kind: "copy" | "move",
): void {
  const { accept, cacheControl } = dest.config;
  let why: string | undefined;
  if (accept !== undefined) {
    why = `into store "${dest.name}", which accepts only ${accept.join(", ")}`;
  } else if (cacheControl !== undefined) {
    why = `into store "${dest.name}", which sets Cache-Control`;
  } else if (row.contentDisposition !== undefined) {
    why = "with its own Content-Disposition";
  }
  if (why !== undefined) {
    throw new ObjectsError(
      "TYPE_REFUSED",
      `object ${row._id} has no content type: pass to.contentType to ${kind} it ${why}`,
    );
  }
}

/**
 * What a transfer registers at the destination for `row`: a pending upload
 * of its size, tenant and disposition (a copy's metadata too), at
 * `to.key`, or `to.keyPrefix` + its key (a prefix copy swaps `prefix` for
 * it), else a key the destination chooses. A key copy has `to.contentType`
 * or the source's type, none for a source without one; any other has
 * `to.contentType` or the source's, `application/octet-stream` for none.
 */
export function destInput(
  kind: "copy" | "move",
  row: Doc<"objects"> & { key: string },
  { from, to, owner }: CopyParams,
): PendingInput {
  const rest =
    isPrefix(from) && row.key.startsWith(from.prefix)
      ? row.key.slice(from.prefix.length)
      : row.key;
  const key =
    to.key ?? (to.keyPrefix === undefined ? undefined : to.keyPrefix + rest);
  const contentType =
    to.contentType ?? (to.key === undefined ? typeOf(row) : row.contentType);
  return {
    owner: kind === "copy" ? (owner ?? row.owner) : row.owner,
    ...(contentType === undefined ? {} : { contentType }),
    ...(row.size === undefined ? {} : { size: row.size }),
    ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
    ...(key === undefined ? {} : { key }),
    ...(kind === "copy" && row.metadata !== undefined
      ? { metadata: row.metadata }
      : {}),
    ...(row.contentDisposition === undefined
      ? {}
      : { contentDisposition: row.contentDisposition }),
  };
}

/**
 * Registers a transfer's destination as an upload is (the destination's
 * limits, types, key rules and quota), held by the job
 * (`completedBy: "app"`) so the sweep leaves it to the job.
 */
export async function registerDest(
  ctx: MutationCtx,
  configHash: string,
  dest: NamedStore,
  input: PendingInput,
): Promise<{ id: Id<"objects">; key?: string }> {
  const { id, key } = await insertPending(ctx, configHash, dest, input);
  await reserve(ctx, dest, input.tenant, input.owner, input.size ?? 0, 1);
  await ctx.db.patch(id, { origin: "copy", completedBy: "app" });
  return key === undefined ? { id } : { id, key };
}

/**
 * Starts copying (`keepSource`) or moving objects to another store (or
 * another key in the same one), as a job; returns its id. `from` is one
 * object (id or `{ store, key, tenant? }`) or every registered object under
 * `{ store, prefix, tenant? }` of that tenant (none: only tenantless ones,
 * as key lookups), read in pages of 100 over the register. Each object
 * goes to `to.keyPrefix` + its key (a prefix copy swaps `prefix` for
 * `to.keyPrefix`), which needs `appKeys`; without `keyPrefix` the
 * destination chooses the key (`keyPrefix + id`, or a Convex storage id).
 * A one-object copy or move may name its exact key (`to.key`, needs
 * `appKeys`) and its type (`to.contentType`). A key copy or move registers
 * its destination here (a move's with the object's owner and no metadata),
 * so a key already taken or a quota used up is refused at the call; it
 * keeps a source without a type type-less, and pins the source's etag,
 * size and type, which `begin` checks again; for a move, `begin` also
 * checks the source is still at the store and key the call saw (a copy
 * reads it wherever it is now).
 *
 * A copy is a new `ready` object (`origin: "copy"`, owned by `owner` or the
 * source's owner, with its metadata) once its bytes are verified, and runs
 * `onUploaded`. A move keeps the object's id: it is repointed to the new
 * store and key once the destination is verified, then the source is
 * deleted (no `onDeleted`: the object still exists). Each item is checked
 * against the destination's limits, types and quota as an upload is; one
 * that fails is recorded and the job carries on.
 */
export const copy = mutation({
  args: {
    config: vRuntimeConfig,
    from: v.union(
      vObjectRef,
      v.object({
        store: v.string(),
        prefix: v.string(),
        tenant: v.optional(v.string()),
      }),
    ),
    to: v.object({
      store: v.string(),
      keyPrefix: v.optional(v.string()),
      key: v.optional(v.string()),
      contentType: v.optional(v.string()),
    }),
    keepSource: v.boolean(),
    owner: v.optional(v.string()),
  },
  returns: v.string(),
  handler: async (ctx, { config, from, to, keepSource, owner }) => {
    await recordConfig(ctx, config);
    const dest = storeOf(config, to.store);
    if (!keepSource && owner !== undefined) {
      throw new Error("a move keeps the object's owner: pass no owner");
    }
    const exact = to.key !== undefined || to.contentType !== undefined;
    const kind = keepSource ? "copy" : "move";
    if (to.key !== undefined && to.keyPrefix !== undefined) {
      throw new Error("pass to.key or to.keyPrefix, not both");
    }
    if (exact && isPrefix(from)) {
      throw new Error(
        `to.key and to.contentType are for a one-object ${kind}, not a prefix ${kind}`,
      );
    }
    if (to.key !== undefined && !dest.caps.appKeys) {
      throw capabilityError(
        "appKeys",
        `${keepSource ? "copying" : "moving"} to a chosen key`,
      );
    }
    if (to.keyPrefix !== undefined) {
      if (!dest.caps.appKeys) {
        throw capabilityError(
          "appKeys",
          `${keepSource ? "copying" : "moving"} to a chosen key prefix`,
        );
      }
      assertWellFormedPrefix(to.keyPrefix, "key prefix");
      if (!keyUnderPrefix(to.keyPrefix, dest.config.keyPrefix)) {
        throw new ObjectsError(
          "KEY_INVALID",
          `invalid key prefix: "${to.keyPrefix}" is not under store "${to.store}"'s prefix "${dest.config.keyPrefix}"`,
        );
      }
    }
    const params: CopyParams = {
      from,
      to,
      ...(owner === undefined ? {} : { owner }),
    };
    if (isPrefix(from)) {
      const source = storeOf(config, from.store);
      // Any prefix may be copied (`""` is the whole store), but not one
      // with a lone surrogate: the register's range would be malformed.
      assertWellFormedPrefix(from.prefix);
      assertWholeStore(
        source,
        from.prefix,
        `a prefix ${kind} takes only the empty prefix, every object`,
      );
      // Destination keys inside the source range would be read again by a
      // later page, and copied again.
      if (from.store === to.store && rereads(from.prefix, to, dest)) {
        throw new Error(
          `the destination keys would fall under the source prefix "${from.prefix}"`,
        );
      }
      const jobId = await createJob(ctx, kind, config.hash, params);
      await ctx.scheduler.runAfter(0, internal.jobs.copy.page, { jobId });
      return jobId;
    }
    const row = await readyRow(ctx, from);
    checkFits(dest, row, to, keepSource ? "copying" : "moving");
    const jobId = await createJob(ctx, kind, config.hash, params);
    if (to.key === undefined) {
      const item = await insertItem(ctx, jobId, {
        key: row.key,
        objectId: row._id,
      });
      await enqueueStep(ctx, item);
      return jobId;
    }
    // A key copy registers its destination now: any refusal (the key
    // taken, the quota used up) throws here, and nothing is kept. The
    // source's version (etag, size, type) is pinned as it is now, and a
    // move's place too; `begin` checks they are still so.
    refuseChanging(row);
    if (to.contentType === undefined && row.contentType === undefined) {
      checkTypeless(dest, row, keepSource ? "copy" : "move");
    }
    const { id: destId, key } = await registerDest(
      ctx,
      config.hash,
      dest,
      destInput(keepSource ? "copy" : "move", row, params),
    );
    const item = await insertItem(ctx, jobId, {
      key: row.key,
      objectId: row._id,
      destId,
      ...(key === undefined ? {} : { destKey: key }),
      srcStore: row.store,
      ...(row.etag === undefined ? {} : { srcEtag: row.etag }),
      ...(row.size === undefined ? {} : { size: row.size }),
      srcType: row.contentType ?? null,
    });
    await enqueueStep(ctx, item);
    return jobId;
  },
});

/**
 * Reads the next page of a prefix copy (100 rows over `by_store_key`) and
 * queues an item for each live object of the job's tenant in it that has
 * none in the job yet; the next page is read once these have settled
 * (`advance`).
 */
export const page = internalMutation({
  args: { jobId: v.id("jobs") },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    const job = await ctx.db.get(jobId);
    if (job?.status !== "running") return null;
    const { from } = job.params as CopyParams;
    if (!isPrefix(from)) return null;
    const { range, cursor, save } = registerPage(from.prefix, job.cursor);
    const result = await ctx.db
      .query("objects")
      .withIndex("by_store_key", (q) => {
        const lower = q.eq("store", from.store).gte("key", range.gte);
        return range.lt === undefined ? lower : lower.lt("key", range.lt);
      })
      .paginate({ cursor, numItems: PAGE });
    await ctx.db.patch(jobId, {
      cursor: result.isDone ? undefined : save(result.continueCursor),
    });
    let queued = 0;
    for (const row of result.page) {
      if (row.key === undefined || row.tenant !== from.tenant) continue;
      if (row.status !== "ready" && row.status !== "replacing") continue;
      // An object renamed (a move to a key) into the part of the range not
      // read yet is read again: the job has taken it already.
      const taken = await ctx.db
        .query("jobItems")
        .withIndex("by_job_object", (q) =>
          q.eq("jobId", jobId).eq("objectId", row._id),
        )
        .first();
      if (taken !== null) continue;
      const item = await insertItem(ctx, jobId, {
        key: row.key,
        objectId: row._id,
      });
      await enqueueStep(ctx, item);
      queued++;
    }
    if (queued === 0) await advance(ctx, jobId);
    return null;
  },
});
