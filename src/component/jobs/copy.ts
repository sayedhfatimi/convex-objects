import { v } from "convex/values";
import { capabilityError } from "../../providers/s3/errors.js";
import { keyUnderPrefix, prefixRange } from "../../shared/keys.js";
import { type ObjectRef, ObjectsError } from "../../shared/types.js";
import { vObjectRef, vRuntimeConfig } from "../../shared/validators.js";
import { internal } from "../_generated/api.js";
import type { Doc } from "../_generated/dataModel.js";
import {
  internalMutation,
  type MutationCtx,
  mutation,
} from "../_generated/server.js";
import { type NamedStore, recordConfig, storeOf } from "../config.js";
import { resolveRef } from "../queries.js";
import { checkSize, checkType } from "../uploadChecks.js";
import { advance, createJob, enqueueStep, insertItem } from "./jobs.js";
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
  to: { store: string; keyPrefix?: string };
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
 * Throws at the call when `dest` can't take `row` (one object, its size
 * known): its limits, accepted types and stored headers, as `begin` checks
 * again, and a size past what one write can carry into a store without
 * multipart (a server-side copy aside, which may yet apply).
 */
function checkFits(dest: NamedStore, row: Doc<"objects">): void {
  checkSize(dest, row.size);
  checkType(dest, row.contentType ?? "application/octet-stream");
  if (row.contentDisposition !== undefined && !dest.caps.storedHeaders) {
    throw capabilityError(
      "storedHeaders",
      "copying an object's own Content-Disposition",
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
      `copying ${row.size} bytes into store "${dest.name}" (over its single-upload limit of ${caps.maxSinglePut})`,
    );
  }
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
    to: v.object({ store: v.string(), keyPrefix: v.optional(v.string()) }),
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
    if (to.keyPrefix !== undefined) {
      if (!dest.caps.appKeys) {
        throw capabilityError("appKeys", "copying to a chosen key prefix");
      }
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
    const kind = keepSource ? "copy" : "move";
    if (isPrefix(from)) {
      storeOf(config, from.store);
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
    checkFits(dest, row);
    const jobId = await createJob(ctx, kind, config.hash, params);
    const item = await insertItem(ctx, jobId, {
      key: row.key,
      objectId: row._id,
    });
    await enqueueStep(ctx, item);
    return jobId;
  },
});

/**
 * Reads the next page of a prefix copy (100 rows over `by_store_key`) and
 * queues an item for each live object of the job's tenant in it; the next page is read once
 * these have settled (`advance`).
 */
export const page = internalMutation({
  args: { jobId: v.id("jobs") },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    const job = await ctx.db.get(jobId);
    if (job?.status !== "running") return null;
    const { from } = job.params as CopyParams;
    if (!isPrefix(from)) return null;
    const range = prefixRange(from.prefix);
    const result = await ctx.db
      .query("objects")
      .withIndex("by_store_key", (q) =>
        q.eq("store", from.store).gte("key", range.gte).lt("key", range.lt),
      )
      .paginate({ cursor: job.cursor ?? null, numItems: PAGE });
    await ctx.db.patch(jobId, {
      cursor: result.isDone ? undefined : result.continueCursor,
    });
    let queued = 0;
    for (const row of result.page) {
      if (row.key === undefined || row.tenant !== from.tenant) continue;
      if (row.status !== "ready" && row.status !== "replacing") continue;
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
