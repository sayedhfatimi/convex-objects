import { vOnCompleteArgs } from "@convex-dev/workpool";
import type { FunctionHandle } from "convex/server";
import { v } from "convex/values";
import { filesOf } from "../../providers/presets.js";
import { adapterFor } from "../../providers/registry.js";
import { capabilityError } from "../../providers/s3/errors.js";
import type { AdapterContext, ObjectAdapter } from "../../providers/types.js";
import { assertSafeKey, compareUtf8, prefixRange } from "../../shared/keys.js";
import { ObjectsError, type ObjectsErrorData } from "../../shared/types.js";
import { validContentType } from "../../shared/uploadRules.js";
import { vRuntimeConfig, vStoreConfig } from "../../shared/validators.js";
import { internal } from "../_generated/api.js";
import type { Doc, Id } from "../_generated/dataModel.js";
import {
  type ActionCtx,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
} from "../_generated/server.js";
import { cleanedSince } from "../cleaned.js";
import {
  appStores,
  assertListPrefix,
  type NamedStore,
  recordConfig,
  storeOf,
} from "../config.js";
import { scrubError, secretsOf } from "../credentials.js";
import { keyHeld, LIVE, rowsAtKey } from "../queries.js";
import { isRetired } from "../retired.js";
import { adjust } from "../usage.js";
import { adapterContext, RETRY } from "../verify.js";
import { createJob, failJob, jobConfig, transferPool } from "./jobs.js";

/**
 * Adoption and reconciliation (spec "Adoption and reconciliation"): a job
 * that lists the provider under a prefix one page at a time and merges each
 * page with the register's `by_store_key` range in key order. Keys only the
 * provider has are registered `ready` (`origin: "adopted"`, an app key, the
 * job's tenant or the one the owner query answers for the key, the owner
 * from the app) in `mode: "adopt"`, and counted in
 * `mode: "report"`; rows of the job's tenant whose object the provider no
 * longer has are written as `missing` items in both modes. A key the
 * register can't take (unsafe, such as an S3 folder placeholder `dir/`), one
 * the app's owner query maps to `null`, and one a delete still holds are
 * skipped and counted. Each step is an action on the `transfer` pool; every
 * write is a mutation that checks the job is still where the step found it,
 * so a retried step never registers or reports a key twice.
 *
 * A store whose adapter lists in creation order (the app's storage: random
 * storage ids, no prefixes) has no key range to merge a page with: its job
 * lists every page first (`phase: "list"`), then reads the register in key
 * order and asks the provider which of its files are gone (`phase:
 * "missing"`). There a file is also skipped while an upload that may claim
 * it by id is open (`openUploadsSince`).
 */

/** Keys one provider listing returns per step. */
export const LIST_PAGE = 1000;
/** Keys per owner-query call and per registering mutation; register rows per merge read. */
export const BATCH = 250;
/** Register batches one step of the missing pass checks before it queues the next step. */
export const MISSING_BATCHES = 8;

export type AdoptParams = {
  store: string;
  prefix: string;
  tenant?: string;
  mode: "adopt" | "report";
  /** A fixed owner, or the app's query `({ store, keys }) => (string | { owner, tenant? } | null)[]`. */
  owner?: string | { handle: string };
};

const vPhase = v.union(v.literal("list"), v.literal("missing"));

const vListed = v.object({
  key: v.string(),
  size: v.number(),
  etag: v.string(),
  lastModified: v.number(),
  contentType: v.optional(v.string()),
});

async function enqueue(ctx: MutationCtx, jobId: Id<"jobs">): Promise<void> {
  await transferPool.enqueueAction(
    ctx,
    internal.jobs.adopt.step,
    { jobId },
    {
      retry: RETRY,
      onComplete: internal.jobs.adopt.stepFinished,
      context: { jobId },
    },
  );
}

/**
 * Starts adopting (`mode: "adopt"`) or reconciling (`mode: "report"`)
 * everything under `prefix` in `store`, as a job; returns its id. `owner`
 * is needed to adopt: a fixed string, or `{ handle }`, the app's query
 * called once per batch of at most 250 keys. Refused on a store that can't
 * list (`CAPABILITY list`), and for a prefix outside the store's
 * `keyPrefix` or, on the app's storage, any prefix but the empty one
 * (`KEY_INVALID`).
 */
export const adopt = mutation({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    prefix: v.string(),
    owner: v.optional(v.union(v.string(), v.object({ handle: v.string() }))),
    tenant: v.optional(v.string()),
    mode: v.union(v.literal("adopt"), v.literal("report")),
  },
  returns: v.string(),
  handler: async (
    ctx,
    { config, store: name, prefix, owner, tenant, mode },
  ) => {
    await recordConfig(ctx, config);
    const store = storeOf(config, name);
    if (!store.caps.list) {
      throw capabilityError(
        "list",
        mode === "adopt" ? "adopting objects" : "reconciling the register",
      );
    }
    assertListPrefix(store, prefix);
    if (mode === "adopt" && owner === undefined) {
      throw new ObjectsError(
        "NOT_FOUND",
        "adopting needs an owner: a fixed string or the app's owner query",
      );
    }
    const params: AdoptParams = {
      store: name,
      prefix,
      mode,
      ...(tenant === undefined ? {} : { tenant }),
      ...(owner === undefined || mode === "report" ? {} : { owner }),
    };
    const jobId = await createJob(
      ctx,
      mode === "adopt" ? "adopt" : "reconcile",
      config.hash,
      params,
    );
    await ctx.db.patch(jobId, {
      progress: { objects: 0, bytes: 0, failed: 0, skipped: 0 },
    });
    await enqueue(ctx, jobId);
    return jobId;
  },
});

/** A running adoption job and its parameters; `null` once it has finished. */
async function runningJob(
  ctx: Pick<QueryCtx, "db">,
  jobId: Id<"jobs">,
): Promise<(Doc<"jobs"> & { params: AdoptParams }) | null> {
  const job = await ctx.db.get(jobId);
  if (job?.status !== "running") return null;
  if (job.kind !== "adopt" && job.kind !== "reconcile") return null;
  return job as Doc<"jobs"> & { params: AdoptParams };
}

/**
 * What a step needs: the job's store, where its listing and merge stand
 * (and, on a store listed in creation order, its phase), when it began, and
 * the store's config.
 */
export const load = internalQuery({
  args: { jobId: v.id("jobs") },
  returns: v.union(
    v.null(),
    v.object({
      store: v.string(),
      tenant: v.optional(v.string()),
      prefix: v.string(),
      mode: v.union(v.literal("adopt"), v.literal("report")),
      cursor: v.optional(v.string()),
      after: v.optional(v.string()),
      phase: vPhase,
      createdAt: v.number(),
      storeConfig: vStoreConfig,
      credentialsHandle: v.string(),
    }),
  ),
  handler: async (ctx, { jobId }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null) return null;
    const { store, tenant, prefix, mode } = job.params;
    const config = await jobConfig(ctx, job);
    const storeConfig = config?.stores[store];
    if (config === null || storeConfig === undefined) {
      throw new Error(
        `job ${jobId}: the config it was started under is missing`,
      );
    }
    return {
      store,
      prefix,
      mode,
      phase: job.phase ?? "list",
      createdAt: job.createdAt,
      storeConfig,
      credentialsHandle: config.credentialsHandle,
      ...(tenant === undefined ? {} : { tenant }),
      ...(job.cursor === undefined ? {} : { cursor: job.cursor }),
      ...(job.after === undefined ? {} : { after: job.after }),
    };
  },
});

/**
 * The next register rows of the merge: up to 250 rows after `after` (from
 * the prefix's start without it) up to `hi` inclusive (the prefix's end
 * without it), with every other row at the last key read, so a key's rows
 * are never split. Returns the rows that should have an object at the
 * provider: the job tenant's `ready` (or `replacing`) rows, not a move's
 * leftovers, registered before the listing (`listedAt`), so an upload
 * finished since doesn't look missing. `last` is the last key read
 * (`undefined` if none), `done` whether the range is exhausted.
 */
export const registerPage = internalQuery({
  args: {
    jobId: v.id("jobs"),
    after: v.optional(v.string()),
    hi: v.optional(v.string()),
    listedAt: v.number(),
  },
  returns: v.object({
    rows: v.array(v.object({ id: v.id("objects"), key: v.string() })),
    last: v.optional(v.string()),
    done: v.boolean(),
  }),
  handler: async (ctx, { jobId, after, hi, listedAt }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null) return { rows: [], done: true };
    const { store, prefix, tenant } = job.params;
    const range = prefixRange(prefix);
    const page = await ctx.db
      .query("objects")
      .withIndex("by_store_key", (q) => {
        const from =
          after === undefined
            ? q.eq("store", store).gte("key", range.gte)
            : q.eq("store", store).gt("key", after);
        if (hi !== undefined) return from.lte("key", hi);
        return range.lt === undefined ? from : from.lt("key", range.lt);
      })
      .take(BATCH);
    const done = page.length < BATCH;
    const last = page.at(-1)?.key;
    const read = new Map(page.map((r) => [r._id, r]));
    if (!done && last !== undefined) {
      for (const r of await rowsAtKey(ctx, store, last)) read.set(r._id, r);
    }
    const rows: { id: Id<"objects">; key: string }[] = [];
    for (const r of read.values()) {
      if (r.key === undefined || r.tenant !== tenant) continue;
      if (r.movedTo !== undefined) continue;
      if (r.status !== "ready" && r.status !== "replacing") continue;
      if (r.createdAt > listedAt || (r.readyAt ?? 0) > listedAt) continue;
      rows.push({ id: r._id, key: r.key });
    }
    return {
      rows,
      done,
      ...(last === undefined ? {} : { last }),
    };
  },
});

/**
 * Writes register rows whose object the listing lacks as `missing` items,
 * and moves the merge on to `to`, if the job's merge still stands at
 * `from` in `phase` (absent: `"list"`; else another run of the step got
 * there first: `false`). In the missing pass a row is written only if it
 * is still `ready` (or `replacing`) at that key: the register was read
 * before the provider, so a row a verified replace moved since is not
 * missing. `next`: the step stops here, and the next step is queued.
 */
export const recordMissing = internalMutation({
  args: {
    jobId: v.id("jobs"),
    phase: v.optional(vPhase),
    from: v.optional(v.string()),
    to: v.string(),
    rows: v.array(v.object({ id: v.id("objects"), key: v.string() })),
    next: v.optional(v.boolean()),
  },
  returns: v.boolean(),
  handler: async (ctx, { jobId, phase = "list", from, to, rows, next }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null || (job.phase ?? "list") !== phase || job.after !== from) {
      return false;
    }
    for (const { id, key } of rows) {
      if (phase === "missing") {
        const row = await ctx.db.get(id);
        if (row?.key !== key) continue;
        if (row.status !== "ready" && row.status !== "replacing") continue;
      }
      await ctx.db.insert("jobItems", {
        jobId,
        objectId: id,
        key,
        status: "missing",
        etags: [],
        bytesDone: 0,
        error: "the provider has no object at this key",
      });
    }
    await ctx.db.patch(jobId, { after: to });
    if (next) await enqueue(ctx, jobId);
    return true;
  },
});

/**
 * The missing pass has read the whole register: the job is done, if it
 * still stands at `from` in the missing phase (else another run of the
 * step finished it).
 */
export const missingDone = internalMutation({
  args: { jobId: v.id("jobs"), from: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { jobId, from }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null || job.phase !== "missing" || job.after !== from) {
      return null;
    }
    await ctx.db.patch(jobId, {
      status: "done",
      finishedAt: Date.now(),
      after: undefined,
    });
    return null;
  },
});

/**
 * When the earliest open upload into the app's storage that has no key yet
 * began: the earliest `createdAt` of a keyless `pending` row, or
 * `replacing.startedAt` of a keyless open replacement, in any of `stores`
 * (the app stores); `undefined` when none is open. Its file, stored since
 * and not yet reported, may be claimed by its id at any time: adoption
 * skips every file created at or after it.
 */
export async function openUploadsSince(
  ctx: Pick<QueryCtx, "db">,
  stores: readonly string[],
): Promise<number | undefined> {
  let since: number | undefined;
  const earliest = (at: number) => {
    if (since === undefined || at < since) since = at;
  };
  for (const store of stores) {
    const pending = await ctx.db
      .query("objects")
      .withIndex("by_store_status", (q) =>
        q.eq("store", store).eq("status", "pending"),
      )
      .filter((q) => q.eq(q.field("key"), undefined))
      .first();
    if (pending !== null) earliest(pending.createdAt);
    const replacing = await ctx.db
      .query("objects")
      .withIndex("by_store_replacing_started", (q) =>
        q.eq("store", store).gte("replacing.startedAt", 0),
      )
      .filter((q) => q.eq(q.field("replacing.key"), undefined))
      .first();
    if (replacing?.replacing !== undefined) {
      earliest(replacing.replacing.startedAt);
    }
  }
  return since;
}

/**
 * What `keyState` reads once per batch: the stores whose keys share the
 * job store's key space (every app store for an app store, else the store
 * alone), and, for an app store, `openUploadsSince` over them.
 */
type KeySpace = { stores: string[]; openSince: number | undefined };

async function keySpaceOf(
  ctx: Pick<QueryCtx, "db">,
  store: NamedStore,
): Promise<KeySpace> {
  if (filesOf(store.config) !== "app") {
    return { stores: [store.name], openSince: undefined };
  }
  const stores = [...new Set([store.name, ...(await appStores(ctx)).keys()])];
  return { stores, openSince: await openUploadsSince(ctx, stores) };
}

/**
 * Whether a listed object's `key` is registered (a live row holds it, in
 * any tenant: keys are shared across tenants; for an app key, in any app
 * store), held, or free to adopt. Held: an upload that may claim it is open
 * (an app file created at or after `space.openSince`), a delete still owes
 * its bytes a cleanup, an open replacement writes it, an immutable store
 * keeps it for good, or its bytes were deleted since the listing taken at
 * `listedAt` (the cleaned-keys log), which may so show bytes that are gone
 * (a `deletePrefix` beside the adoption, a move's leftover, a cleaned
 * stray, a discarded upload), whether or not a row is left at the key.
 */
async function keyState(
  ctx: Pick<QueryCtx, "db">,
  store: NamedStore,
  space: KeySpace,
  { key, lastModified }: { key: string; lastModified: number },
  listedAt: number,
): Promise<"registered" | "held" | "free"> {
  const rows = await rowsAtKey(ctx, store.name, key);
  if (rows.some((r) => LIVE.has(r.status))) return "registered";
  for (const other of space.stores) {
    if (other === store.name) continue;
    const theirs = await rowsAtKey(ctx, other, key);
    if (theirs.some((r) => LIVE.has(r.status))) return "registered";
  }
  if (space.openSince !== undefined && lastModified >= space.openSince) {
    return "held";
  }
  if (
    store.config.immutable &&
    (rows.length > 0 || (await isRetired(ctx, store.name, key)))
  ) {
    return "held";
  }
  if (await cleanedSince(ctx, space.stores, key, listedAt)) return "held";
  for (const name of space.stores) {
    if (await keyHeld(ctx, name, key)) return "held";
  }
  return "free";
}

/** The job's store, from the config it was started under. */
async function storeOfJob(
  ctx: Pick<QueryCtx, "db">,
  job: Doc<"jobs"> & { params: AdoptParams },
): Promise<NamedStore> {
  const config = await jobConfig(ctx, job);
  if (config === null) {
    throw new Error(
      `job ${job._id}: the config it was started under is missing`,
    );
  }
  return storeOf(config, job.params.store);
}

/** Reconciliation: how many of the listed `items` adoption would register (`free`), and how many it would skip (`held`). */
export const unregistered = internalQuery({
  args: {
    jobId: v.id("jobs"),
    items: v.array(vListed),
    listedAt: v.number(),
  },
  returns: v.object({ free: v.number(), held: v.number() }),
  handler: async (ctx, { jobId, items, listedAt }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null) return { free: 0, held: 0 };
    const store = await storeOfJob(ctx, job);
    const space = await keySpaceOf(ctx, store);
    let free = 0;
    let held = 0;
    for (const item of items) {
      const state = await keyState(ctx, store, space, item, listedAt);
      if (state === "free") free++;
      else if (state === "held") held++;
    }
    return { free, held };
  },
});

/** One key's answer: its owner and, from an `AdoptOwner`, its own tenant (`null`: none). */
type OwnerAnswer = { owner: string; tenant?: string | null } | null;

/**
 * What is wrong with `o` as an owner query's answer for one key (a string,
 * `{ owner, tenant? }` or `null`); `null` when nothing is.
 */
function answerProblem(o: unknown): string | null {
  if (o === null || typeof o === "string") return null;
  if (typeof o !== "object" || Array.isArray(o)) {
    return "it is not a string, { owner, tenant? } or null";
  }
  const { owner, tenant, ...rest } = o as {
    owner?: unknown;
    tenant?: unknown;
  };
  // Any other field is a mistake (a misspelt tenant) that would silently
  // give the key the job's tenant.
  const extra = Object.keys(rest)[0];
  if (extra !== undefined) return `field "${extra}" is not "owner" or "tenant"`;
  if (typeof owner !== "string") return `"owner" is not a string`;
  if (tenant !== undefined && tenant !== null && typeof tenant !== "string") {
    return `"tenant" is not a string or null`;
  }
  return null;
}

/**
 * The app's owners for `keys`, one call for the batch, each as
 * `{ owner, tenant? }` (`null` to skip); throws unless it answers one per
 * key.
 */
async function ownersOf(
  ctx: MutationCtx,
  handle: string,
  store: string,
  keys: string[],
): Promise<OwnerAnswer[]> {
  const owners: unknown = await ctx.runQuery(
    handle as FunctionHandle<"query">,
    { store, keys },
  );
  if (!Array.isArray(owners) || owners.length !== keys.length) {
    throw new Error(
      `the owner query must answer one owner (a string, or null to skip the key) per key: asked for ${keys.length}`,
    );
  }
  for (const [i, answer] of owners.entries()) {
    const problem = answerProblem(answer);
    if (problem !== null) {
      throw new Error(
        `the owner query's answer for key ${JSON.stringify(keys[i])} is not an owner: ${problem}`,
      );
    }
  }
  return (owners as (string | OwnerAnswer)[]).map((o) =>
    typeof o === "string" ? { owner: o } : o,
  );
}

/**
 * Registers a batch (at most 250) of listed keys the register lacks, if the
 * job's listing still stands at `cursor` (in the list phase): each `ready`,
 * `origin: "adopted"`, an app key (no `componentKey`; on the app's storage,
 * where Convex chose the key, `componentKey`), the job's tenant (or the
 * one the owner query answered for the key) and config, the listing's
 * size, etag and well-formed content type, `readyAt` the object's
 * `lastModified`, and counted in the store's quota (never refused by it:
 * the bytes are already stored). No expiry is set and no `onUploaded` queued: nothing was
 * uploaded. The owner query is asked once, for the keys still free. Returns
 * how many keys were skipped (held, or mapped to `null`); `null` if the job
 * moved on.
 */
export const register = internalMutation({
  args: {
    jobId: v.id("jobs"),
    cursor: v.optional(v.string()),
    items: v.array(vListed),
    listedAt: v.number(),
  },
  returns: v.union(v.null(), v.number()),
  handler: async (ctx, { jobId, cursor, items, listedAt }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null || job.cursor !== cursor) return null;
    if ((job.phase ?? "list") !== "list") return null;
    const store = await storeOfJob(ctx, job);
    const space = await keySpaceOf(ctx, store);
    const { owner, tenant } = job.params;
    let skipped = 0;
    const free: typeof items = [];
    for (const item of items) {
      const state = await keyState(ctx, store, space, item, listedAt);
      if (state === "held") skipped++;
      else if (state === "free") free.push(item);
    }
    if (free.length === 0 || owner === undefined) return skipped;
    const owners: OwnerAnswer[] =
      typeof owner === "string"
        ? free.map(() => ({ owner }))
        : await ownersOf(
            ctx,
            owner.handle,
            store.name,
            free.map((i) => i.key),
          );
    const now = Date.now();
    const componentKey = filesOf(store.config) === "app";
    let objects = 0;
    let bytes = 0;
    for (const [i, item] of free.entries()) {
      const answer = owners[i];
      if (answer === null || answer === undefined) {
        skipped++;
        continue;
      }
      const who = answer.owner;
      // An answer's tenant replaces the job's for its key; `null`: none.
      const keyTenant =
        answer.tenant === undefined ? tenant : (answer.tenant ?? undefined);
      await ctx.db.insert("objects", {
        store: store.name,
        key: item.key,
        owner: who,
        status: "ready",
        size: item.size,
        etag: item.etag,
        origin: "adopted",
        configHash: job.configHash,
        createdAt: now,
        readyAt: item.lastModified,
        ...(componentKey ? { componentKey } : {}),
        ...(item.contentType !== undefined && validContentType(item.contentType)
          ? { contentType: item.contentType }
          : {}),
        ...(keyTenant === undefined ? {} : { tenant: keyTenant }),
      });
      await adjust(ctx, store, keyTenant, who, {
        bytes: item.size,
        count: 1,
      });
      objects++;
      bytes += item.size;
    }
    await ctx.db.patch(jobId, {
      progress: {
        ...job.progress,
        objects: job.progress.objects + objects,
        bytes: job.progress.bytes + bytes,
      },
    });
    return skipped;
  },
});

/**
 * A listed page is merged, if the job's listing still stands at `cursor`
 * in the list phase: its skipped keys (and, reconciling, the keys found
 * unregistered) are counted, the listing moves to `next` and the merge to
 * `hi`, and the next step is queued; after the last page the job is done,
 * or, on a store listed in creation order, moves to the missing phase.
 */
export const pageDone = internalMutation({
  args: {
    jobId: v.id("jobs"),
    cursor: v.optional(v.string()),
    next: v.optional(v.string()),
    hi: v.optional(v.string()),
    skipped: v.number(),
    found: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { jobId, cursor, next, hi, skipped, found }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null || job.cursor !== cursor) return null;
    if ((job.phase ?? "list") !== "list") return null;
    const progress = {
      ...job.progress,
      objects: job.progress.objects + found,
      skipped: (job.progress.skipped ?? 0) + skipped,
    };
    if (
      next === undefined &&
      (await storeOfJob(ctx, job)).adapter.listOrder === "creation"
    ) {
      // Every file is listed: now the register's rows whose file is gone.
      await ctx.db.patch(jobId, {
        phase: "missing",
        progress,
        cursor: undefined,
        after: undefined,
      });
      await enqueue(ctx, jobId);
      return null;
    }
    if (next === undefined) {
      await ctx.db.patch(jobId, {
        status: "done",
        finishedAt: Date.now(),
        progress,
        cursor: undefined,
        after: undefined,
      });
      return null;
    }
    // The merge never moves back (a listing that changed under a retry).
    const after =
      hi === undefined ||
      (job.after !== undefined && compareUtf8(job.after, hi) > 0)
        ? job.after
        : hi;
    await ctx.db.patch(jobId, { cursor: next, after, progress });
    await enqueue(ctx, jobId);
    return null;
  },
});

/**
 * One step of the missing pass, on a store listed in creation order: up to
 * 8 batches of the register's rows (250 each, in key order, from where the
 * pass stands), each checked at the provider in one `headMany`, the rows
 * whose file is gone written as `missing` items; then the next step is
 * queued, or, the register read to its end, the job is done. Rows
 * registered after the job began (`createdAt`) are not checked.
 */
async function missingPass(
  ctx: ActionCtx,
  jobId: Id<"jobs">,
  job: { after?: string; createdAt: number },
  adapter: ObjectAdapter,
  actx: AdapterContext,
): Promise<void> {
  let after = job.after;
  for (let batch = 1; ; batch++) {
    const page = await ctx.runQuery(internal.jobs.adopt.registerPage, {
      jobId,
      listedAt: job.createdAt,
      ...(after === undefined ? {} : { after }),
    });
    if (page.last !== undefined) {
      const keys = page.rows.map((r) => r.key);
      const metas =
        keys.length === 0
          ? []
          : adapter.headMany
            ? await adapter.headMany(actx, keys)
            : await Promise.all(keys.map((k) => adapter.head(actx, k)));
      const next = !page.done && batch === MISSING_BATCHES;
      const moved = await ctx.runMutation(internal.jobs.adopt.recordMissing, {
        jobId,
        phase: "missing",
        to: page.last,
        rows: page.rows.filter((_, i) => metas[i] === null),
        ...(after === undefined ? {} : { from: after }),
        ...(next ? { next } : {}),
      });
      if (!moved || next) return;
      after = page.last;
    }
    if (page.done) {
      await ctx.runMutation(internal.jobs.adopt.missingDone, {
        jobId,
        ...(after === undefined ? {} : { from: after }),
      });
      return;
    }
  }
}

/**
 * One step of an adoption: lists one provider page (1000 keys) and merges
 * it with the register's range up to the page's last key (to the prefix's
 * end after the last page), 250 register rows at a time, writing the rows
 * whose object is gone as `missing` items. Then the page's keys the register
 * can take are registered (or counted, reconciling) 250 at a time, and the
 * page is done. A page listed in creation order has no key range: it is not
 * merged, and the missing pass (`missingPass`) follows the last page.
 * Provider errors throw, scrubbed of every credential, for the pool to
 * retry.
 */
export const step = internalAction({
  args: { jobId: v.id("jobs") },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    const job = await ctx.runQuery(internal.jobs.adopt.load, { jobId });
    if (job === null) return null;
    let secrets: string[] = [];
    try {
      const adapter = adapterFor(job.storeConfig);
      const actx = await adapterContext(ctx, job, "list", (c) => {
        secrets = secretsOf(c);
      });
      if (job.phase === "missing") {
        await missingPass(ctx, jobId, job, adapter, actx);
        return null;
      }
      const byKey = adapter.listOrder !== "creation";
      const listedAt = Date.now();
      const listing = await adapter.list(actx, job.prefix, {
        limit: LIST_PAGE,
        ...(job.cursor === undefined ? {} : { cursor: job.cursor }),
      });
      const listed = new Set(listing.items.map((i) => i.key));
      // The page's share of the register: up to its last key, or to the
      // prefix's end after the last page.
      const hi =
        !byKey || listing.cursor === undefined
          ? undefined
          : listing.items.at(-1)?.key;
      let after = job.after;
      // Nothing to read once the merge is past `hi` (a page listed again
      // after a retry, shorter now).
      const scan = !byKey
        ? false
        : listing.cursor === undefined
          ? true
          : hi !== undefined &&
            (after === undefined || compareUtf8(after, hi) < 0);
      while (scan) {
        const page = await ctx.runQuery(internal.jobs.adopt.registerPage, {
          jobId,
          listedAt,
          ...(after === undefined ? {} : { after }),
          ...(hi === undefined ? {} : { hi }),
        });
        const gone = page.rows.filter((r) => !listed.has(r.key));
        const to = page.done ? (hi ?? page.last ?? after) : page.last;
        if (to !== undefined && (to !== after || gone.length > 0)) {
          const moved = await ctx.runMutation(
            internal.jobs.adopt.recordMissing,
            {
              jobId,
              to,
              rows: gone,
              ...(after === undefined ? {} : { from: after }),
            },
          );
          if (!moved) return null;
          after = to;
        }
        if (page.done) break;
      }
      let totalSkipped = 0;
      let found = 0;
      const safe = listing.items.filter((i) => {
        try {
          assertSafeKey(i.key);
          return true;
        } catch {
          totalSkipped++;
          return false;
        }
      });
      const cursor = job.cursor === undefined ? {} : { cursor: job.cursor };
      for (let i = 0; i < safe.length; i += BATCH) {
        const items = safe.slice(i, i + BATCH);
        if (job.mode === "report") {
          const counted = await ctx.runQuery(internal.jobs.adopt.unregistered, {
            jobId,
            items,
            listedAt,
          });
          found += counted.free;
          totalSkipped += counted.held;
          continue;
        }
        const skipped = await ctx.runMutation(internal.jobs.adopt.register, {
          jobId,
          items,
          listedAt,
          ...cursor,
        });
        if (skipped === null) return null;
        totalSkipped += skipped;
      }
      await ctx.runMutation(internal.jobs.adopt.pageDone, {
        jobId,
        skipped: totalSkipped,
        found,
        ...cursor,
        ...(listing.cursor === undefined ? {} : { next: listing.cursor }),
        ...(hi === undefined ? {} : { hi }),
      });
      return null;
    } catch (e) {
      throw scrubError(e, secrets);
    }
  },
});

/** The pool's verdict on a step: once its retries ran out (or it was canceled), the job fails with the reason. */
export const stepFinished = internalMutation({
  args: vOnCompleteArgs(v.object({ jobId: v.id("jobs") })),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    let reason = "the adoption was canceled";
    if (result.kind === "failed") {
      const data = result.errorData as Partial<ObjectsErrorData> | undefined;
      reason = `the adoption failed: ${typeof data?.message === "string" ? data.message : result.error}`;
    }
    await failJob(ctx, context.jobId, reason);
    return null;
  },
});
