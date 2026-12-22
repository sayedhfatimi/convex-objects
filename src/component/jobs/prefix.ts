import { vOnCompleteArgs } from "@convex-dev/workpool";
import { v } from "convex/values";
import { adapterFor } from "../../providers/registry.js";
import type { ObjectsErrorData, StoreConfig } from "../../shared/types.js";
import { vRuntimeConfig, vStoreConfig } from "../../shared/validators.js";
import { internal } from "../_generated/api.js";
import type { Doc, Id } from "../_generated/dataModel.js";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
} from "../_generated/server.js";
import {
  assertWholeStore,
  configForRow,
  recordConfig,
  storeOf,
} from "../config.js";
import { scrubError, secretsOf } from "../credentials.js";
import {
  cleanupPool,
  DELETABLE,
  enqueueClean,
  finishClean,
  RETRY_LATER_MS,
  startDelete,
  vWork,
  type Work,
  workOf,
} from "../deletes.js";
import { adapterContext, RETRY } from "../verify.js";
import {
  assertPrefix,
  createJob,
  failJob,
  jobConfig,
  registerPage,
  transferPool,
} from "./jobs.js";

/**
 * Deleting every registered object under a prefix (spec contradiction 2:
 * VocaSync's project deletion of `{userId}/{projectUuid}/`), as a job over
 * the register's `by_store_key` range, never the provider's listing. Each
 * object is deleted as `delete` deletes it: `deleting`, its provider delete,
 * then a tombstone (`finishClean`: quota released, `onDeleted`, late-link
 * strays held in `strayKeys`). Each step is an action on the `transfer`
 * pool that marks up to two register pages (500 rows each) `deleting` and
 * deletes their keys in one provider batch delete (`deleteMany`, 1000 keys:
 * S3's DeleteObjects limit). A store without `batchDelete`, and any row
 * whose cleanup is more than deleting its keys (an open multipart to
 * abort) or whose key the batch refused, is handed to the per-object
 * delete, which retries until it succeeds; so is a row with a content type
 * change in flight, whose delete waits for the change (`startDelete`). A key now held by another row
 * is never deleted: `workOf` drops it, and an open multipart there is only
 * aborted (one by one, as above). An item is `done`
 * only once its row is a tombstone, so the job is `done` only once every
 * registered object under the prefix is deleted at the provider.
 */

/** Register rows one page reads. */
export const PAGE = 500;
/** Keys one provider batch delete takes: S3's DeleteObjects limit. */
export const DELETE_BATCH = 1000;
/** Rows per read of a step's batch. */
const LOAD = 250;
/** Rows per settling mutation: each settles a tombstone and queues its hook. */
const SETTLE = 100;
/**
 * The most per-object deletes (`queued` items) one job has outstanding on
 * the `cleanup` pool: past this it reads no further until they finish.
 */
export const MAX_CLEANS = 500;

export type PrefixParams = { store: string; prefix: string; tenant?: string };

async function enqueue(ctx: MutationCtx, jobId: Id<"jobs">): Promise<void> {
  await transferPool.enqueueAction(
    ctx,
    internal.jobs.prefix.step,
    { jobId },
    {
      retry: RETRY,
      onComplete: internal.jobs.prefix.stepFinished,
      context: { jobId },
    },
  );
}

/**
 * Starts deleting every registered object under `prefix` in `store` whose
 * tenant is `tenant` (none: only tenantless rows, as key lookups), as a job;
 * returns its id. The prefix must be under the store's `keyPrefix`.
 */
export const deletePrefix = mutation({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    prefix: v.string(),
    tenant: v.optional(v.string()),
  },
  returns: v.string(),
  handler: async (ctx, { config, store: name, prefix, tenant }) => {
    await recordConfig(ctx, config);
    const store = storeOf(config, name);
    assertPrefix(store, prefix);
    assertWholeStore(
      store,
      prefix,
      "deletePrefix takes only the empty prefix, every object",
    );
    const params: PrefixParams = {
      store: name,
      prefix,
      ...(tenant === undefined ? {} : { tenant }),
    };
    const jobId = await createJob(ctx, "deletePrefix", config.hash, params);
    await enqueue(ctx, jobId);
    return jobId;
  },
});

async function runningJob(
  ctx: Pick<QueryCtx, "db">,
  jobId: Id<"jobs">,
): Promise<(Doc<"jobs"> & { params: PrefixParams }) | null> {
  const job = await ctx.db.get(jobId);
  if (job?.status !== "running" || job.kind !== "deletePrefix") return null;
  return job as Doc<"jobs"> & { params: PrefixParams };
}

const running = (ctx: Pick<QueryCtx, "db">, jobId: Id<"jobs">) =>
  ctx.db
    .query("jobItems")
    .withIndex("by_job_status", (q) =>
      q.eq("jobId", jobId).eq("status", "running"),
    );

const queued = (ctx: Pick<QueryCtx, "db">, jobId: Id<"jobs">) =>
  ctx.db
    .query("jobItems")
    .withIndex("by_job_status", (q) =>
      q.eq("jobId", jobId).eq("status", "queued"),
    );

/** How many more per-object deletes the job may hand out now (`MAX_CLEANS`). */
async function cleansRoom(ctx: Pick<QueryCtx, "db">, jobId: Id<"jobs">) {
  return MAX_CLEANS - (await queued(ctx, jobId).take(MAX_CLEANS)).length;
}

/**
 * Reads the next register page (500 rows) of the prefix and starts
 * deleting the job tenant's objects in it: each becomes `deleting` with a
 * `running` item, for the step's batch delete; on a store without
 * `batchDelete` each is deleted as `delete` would, on the `cleanup` pool
 * (its item `queued` until the row is a tombstone), the page cut to the
 * room `MAX_CLEANS` leaves. A row with a content type change in flight is
 * deleted as `delete` would, once the change has finished, whatever the
 * store (its item `queued`); on a `batchDelete` store such rows can take
 * a page past `MAX_CLEANS`. Reads nothing while the step's batch is full
 * or `MAX_CLEANS` per-object deletes are outstanding. Returns whether
 * another page may be read now.
 */
export const take = internalMutation({
  args: { jobId: v.id("jobs") },
  returns: v.boolean(),
  handler: async (ctx, { jobId }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null || job.scanned === true) return false;
    const busy = await running(ctx, jobId).take(DELETE_BATCH - PAGE + 1);
    if (busy.length > DELETE_BATCH - PAGE) return false;
    const room = await cleansRoom(ctx, jobId);
    if (room <= 0) return false;
    const config = await jobConfig(ctx, job);
    if (config === null) {
      throw new Error(
        `job ${jobId}: the config it was started under is missing`,
      );
    }
    const { store: name, prefix, tenant } = job.params;
    const batched = storeOf(config, name).caps.batchDelete;
    const { range, cursor, save } = registerPage(prefix, job.cursor);
    const result = await ctx.db
      .query("objects")
      .withIndex("by_store_key", (q) => {
        const from = q.eq("store", name).gte("key", range.gte);
        return range.lt === undefined ? from : from.lt("key", range.lt);
      })
      .paginate({
        cursor,
        numItems: batched ? PAGE : Math.min(PAGE, room),
      });
    for (const row of result.page) {
      if (row.key === undefined || row.tenant !== tenant) continue;
      // A move's leftover is the register's own, already deleting.
      if (row.movedTo !== undefined || !DELETABLE.has(row.status)) continue;
      // A row with a type change in flight is deleted as `delete` deletes
      // it, once the change has finished (`startDelete`), never in a batch:
      // its item stays `queued` until then.
      const batch = batched && row.retyping === undefined;
      if (batch) {
        await ctx.db.patch(row._id, { status: "deleting", failure: undefined });
      } else {
        await startDelete(ctx, row, cleanupPool);
      }
      await ctx.db.insert("jobItems", {
        jobId,
        objectId: row._id,
        key: row.key,
        status: batch ? "running" : "queued",
        etags: [],
        bytesDone: 0,
      });
    }
    await ctx.db.patch(jobId, {
      cursor: result.isDone ? undefined : save(result.continueCursor),
      scanned: result.isDone ? true : undefined,
    });
    return !result.isDone;
  },
});

const vEntry = v.object({
  item: v.id("jobItems"),
  /** Absent once the row is gone or no longer `deleting`: nothing is owed. */
  id: v.optional(v.id("objects")),
  configHash: v.optional(v.string()),
  work: v.array(vWork),
});
type Entry = typeof vEntry.type;

/** A store as one config holds it, for the adapter's context. */
type Info = Parameters<typeof adapterContext>[1];

/**
 * A page (250) of the step's batch: each running item's row, what its
 * provider delete owes (`workOf`), and the configs those rows were created
 * under (with the job's tenant, which every row shares).
 */
export const batch = internalQuery({
  args: { jobId: v.id("jobs"), cursor: v.union(v.string(), v.null()) },
  returns: v.object({
    entries: v.array(vEntry),
    configs: v.array(
      v.object({
        hash: v.string(),
        store: v.string(),
        tenant: v.optional(v.string()),
        storeConfig: vStoreConfig,
        credentialsHandle: v.string(),
      }),
    ),
    continueCursor: v.string(),
    isDone: v.boolean(),
  }),
  handler: async (ctx, { jobId, cursor }) => {
    const result = await running(ctx, jobId).paginate({
      cursor,
      numItems: LOAD,
    });
    const entries: Entry[] = [];
    const configs = new Map<
      string,
      {
        hash: string;
        store: string;
        tenant?: string;
        storeConfig: StoreConfig;
        credentialsHandle: string;
      }
    >();
    for (const item of result.page) {
      const row =
        item.objectId === undefined ? null : await ctx.db.get(item.objectId);
      if (row?.status !== "deleting") {
        entries.push({ item: item._id, work: [] });
        continue;
      }
      if (!configs.has(row.configHash)) {
        const found = await configForRow(ctx, row);
        if (found !== null) {
          configs.set(row.configHash, {
            hash: row.configHash,
            store: row.store,
            storeConfig: found.store.config,
            credentialsHandle: found.config.credentialsHandle,
            ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
          });
        }
      }
      entries.push({
        item: item._id,
        id: row._id,
        configHash: row.configHash,
        work: await workOf(ctx, row),
      });
    }
    return {
      entries,
      configs: [...configs.values()],
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

/**
 * Settles a batch's items: `done` rows (their keys deleted) become
 * tombstones as `delete`'s do (`finishClean`); `handOver` rows get the
 * per-object delete, which retries until it succeeds. An item is `done`
 * (and counted) once its row is a tombstone; until then it is `queued`,
 * waiting on the per-object delete (`confirm`). An item already settled is
 * left alone.
 */
export const settle = internalMutation({
  args: {
    jobId: v.id("jobs"),
    done: v.array(
      v.object({
        item: v.id("jobItems"),
        id: v.optional(v.id("objects")),
        work: v.array(vWork),
      }),
    ),
    handOver: v.array(v.id("jobItems")),
  },
  returns: v.null(),
  handler: async (ctx, { jobId, done, handOver }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null) return null;
    let settled = 0;
    for (const d of done) {
      const item = await ctx.db.get(d.item);
      if (item?.status !== "running") continue;
      // Work owed beyond what the batch did (`finishClean` queues it) leaves
      // the row deleting: the item waits for it.
      if (d.id !== undefined) await finishClean(ctx, d.id, d.work);
      if (await waitFor(ctx, d.item)) settled++;
    }
    for (const id of handOver) {
      if (await handOverItem(ctx, id)) settled++;
    }
    await count(ctx, jobId, settled);
    return null;
  },
});

/** Adds `n` objects deleted to the job's progress. */
async function count(ctx: MutationCtx, jobId: Id<"jobs">, n: number) {
  const job = await ctx.db.get(jobId);
  if (job === null || n === 0) return;
  await ctx.db.patch(jobId, {
    progress: { ...job.progress, objects: job.progress.objects + n },
  });
}

/** Whether an item's row is gone or a tombstone: nothing left for the job to wait on. */
async function tombstoned(ctx: Pick<QueryCtx, "db">, item: Doc<"jobItems">) {
  const row =
    item.objectId === undefined ? null : await ctx.db.get(item.objectId);
  return row?.status !== "deleting";
}

/**
 * Settles an item by its row: `done` if the row is a tombstone (`true`),
 * else `queued` until the per-object delete finishes it (`false`).
 */
async function waitFor(ctx: MutationCtx, id: Id<"jobItems">): Promise<boolean> {
  const item = await ctx.db.get(id);
  if (item === null) return false;
  const gone = await tombstoned(ctx, item);
  await ctx.db.patch(id, { status: gone ? "done" : "queued" });
  return gone;
}

/**
 * Hands a running item's row to the per-object delete (`enqueueClean`), its
 * item `queued` until the row is a tombstone; `true` if it already is one
 * (the item is `done`), `false` otherwise or if the item had settled.
 */
async function handOverItem(
  ctx: MutationCtx,
  id: Id<"jobItems">,
): Promise<boolean> {
  const item = await ctx.db.get(id);
  if (item?.status !== "running") return false;
  if (item.objectId !== undefined) {
    const row = await ctx.db.get(item.objectId);
    if (row?.status === "deleting") {
      await enqueueClean(ctx, row._id, cleanupPool);
    }
  }
  return await waitFor(ctx, id);
}

/** The first wait before `confirm` checks the handed-over rows again; it doubles each round. */
export const CONFIRM_MS = 5_000;

/**
 * After a step's batch: the next step while a batch has work left, or the
 * range does and `MAX_CLEANS` leaves room; otherwise `confirm` waits for
 * the rows handed to the per-object delete (and then reads on); once every
 * row is read and none is left, the job is done.
 */
export const next = internalMutation({
  args: { jobId: v.id("jobs") },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null) return null;
    const busy = await running(ctx, jobId).first();
    if (
      busy !== null ||
      (job.scanned !== true && (await cleansRoom(ctx, jobId)) > 0)
    ) {
      await enqueue(ctx, jobId);
      return null;
    }
    await confirmLater(ctx, jobId, 0);
    return null;
  },
});

/**
 * `confirm`'s next round after its wait; the next step instead once the
 * range has rows left and `MAX_CLEANS` leaves room; or the job is done if
 * every row is read and nothing is queued.
 */
async function confirmLater(
  ctx: MutationCtx,
  jobId: Id<"jobs">,
  round: number,
): Promise<void> {
  const job = await runningJob(ctx, jobId);
  if (job === null) return;
  if (job.scanned !== true && (await cleansRoom(ctx, jobId)) > 0) {
    await enqueue(ctx, jobId);
    return;
  }
  if ((await queued(ctx, jobId).first()) === null) {
    await ctx.db.patch(jobId, { status: "done", finishedAt: Date.now() });
    return;
  }
  const wait = Math.min(CONFIRM_MS * 2 ** round, RETRY_LATER_MS);
  await ctx.scheduler.runAfter(wait, internal.jobs.prefix.confirm, {
    jobId,
    cursor: null,
    round,
  });
}

/**
 * Pages through the job's `queued` items (100 at a time, over its own
 * index: never the register), marking `done` those whose row is now a
 * tombstone. After a full pass the job is done if none is left, else
 * another round follows, the wait doubling up to an hour (the per-object
 * delete retries hourly once its pool retries run out).
 */
export const confirm = internalMutation({
  args: {
    jobId: v.id("jobs"),
    cursor: v.union(v.string(), v.null()),
    round: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { jobId, cursor, round }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null) return null;
    const page = await queued(ctx, jobId).paginate({
      cursor,
      numItems: SETTLE,
    });
    let settled = 0;
    for (const item of page.page) {
      if (!(await tombstoned(ctx, item))) continue;
      await ctx.db.patch(item._id, { status: "done" });
      settled++;
    }
    await count(ctx, jobId, settled);
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.jobs.prefix.confirm, {
        jobId,
        cursor: page.continueCursor,
        round,
      });
      return null;
    }
    await confirmLater(ctx, jobId, round + 1);
    return null;
  },
});

/** Only a row whose cleanup is its keys' deletes goes in a batch delete. */
const plain = (work: Work[]) =>
  work.every((w) => w.uploadId === undefined && w.keep !== true);

/**
 * One step of a prefix delete: marks up to two register pages `deleting`
 * (`take`), deletes their keys with one provider batch delete per config
 * the rows were created under, then settles them (`settle`, 100 at a time)
 * and moves the job on (`next`). Provider errors throw, scrubbed of every
 * credential, for the pool to retry; the rows stay `deleting` with their
 * items running, so a retry picks them up.
 */
export const step = internalAction({
  args: { jobId: v.id("jobs") },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    for (let i = 0; i < DELETE_BATCH / PAGE; i++) {
      if (!(await ctx.runMutation(internal.jobs.prefix.take, { jobId }))) {
        break;
      }
    }
    const entries: Entry[] = [];
    const configs = new Map<string, Info>();
    let cursor: string | null = null;
    for (;;) {
      const page: {
        entries: Entry[];
        configs: (Info & { hash: string })[];
        continueCursor: string;
        isDone: boolean;
      } = await ctx.runQuery(internal.jobs.prefix.batch, { jobId, cursor });
      entries.push(...page.entries);
      for (const { hash, ...c } of page.configs) configs.set(hash, c);
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    const done: { item: Id<"jobItems">; id?: Id<"objects">; work: Work[] }[] =
      [];
    const handOver: Id<"jobItems">[] = [];
    const groups = new Map<string, Entry[]>();
    for (const e of entries) {
      if (e.id === undefined) {
        done.push({ item: e.item, work: [] });
      } else if (
        e.configHash === undefined ||
        !configs.has(e.configHash) ||
        !plain(e.work)
      ) {
        handOver.push(e.item);
      } else {
        groups.set(e.configHash, [...(groups.get(e.configHash) ?? []), e]);
      }
    }
    let secrets: string[] = [];
    try {
      for (const [hash, group] of groups) {
        const info = configs.get(hash) as Info;
        const adapter = adapterFor(info.storeConfig);
        if (!adapter.capabilities.batchDelete) {
          handOver.push(...group.map((e) => e.item));
          continue;
        }
        const keys = [
          ...new Set(group.flatMap((e) => e.work.map((w) => w.key))),
        ];
        let failed = new Set<string>();
        if (keys.length > 0) {
          const actx = await adapterContext(ctx, info, "delete", (c) => {
            secrets = secretsOf(c);
          });
          const result = await adapter.deleteMany(actx, keys);
          failed = new Set(result.failed.map((f) => f.key));
        }
        for (const e of group) {
          if (e.work.some((w) => failed.has(w.key))) handOver.push(e.item);
          else done.push({ item: e.item, id: e.id, work: e.work });
        }
      }
    } catch (e) {
      throw scrubError(e, secrets);
    }
    for (let i = 0; i < Math.max(done.length, handOver.length); i += SETTLE) {
      await ctx.runMutation(internal.jobs.prefix.settle, {
        jobId,
        done: done.slice(i, i + SETTLE),
        handOver: handOver.slice(i, i + SETTLE),
      });
    }
    await ctx.runMutation(internal.jobs.prefix.next, { jobId });
    return null;
  },
});

/**
 * The pool's verdict on a step. Once its retries ran out (or it was
 * canceled), its batch is handed to the per-object delete (`release`) and
 * the job carries on; a step that failed with no batch to hand over (it
 * could not read the register) fails the job.
 */
export const stepFinished = internalMutation({
  args: vOnCompleteArgs(v.object({ jobId: v.id("jobs") })),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    let reason = "the prefix delete was canceled";
    if (result.kind === "failed") {
      const data = result.errorData as Partial<ObjectsErrorData> | undefined;
      reason = `the prefix delete failed: ${typeof data?.message === "string" ? data.message : result.error}`;
    }
    await release(ctx, context.jobId, reason, 0);
    return null;
  },
});

/** Hands a failed step's batch to the per-object delete, 100 items at a time, then queues the next step. */
async function release(
  ctx: MutationCtx,
  jobId: Id<"jobs">,
  reason: string,
  handed: number,
): Promise<void> {
  const job = await runningJob(ctx, jobId);
  if (job === null) return;
  const items = await running(ctx, jobId).take(SETTLE);
  let settled = 0;
  for (const item of items) {
    if (await handOverItem(ctx, item._id)) settled++;
  }
  await count(ctx, jobId, settled);
  if (items.length === SETTLE) {
    await ctx.scheduler.runAfter(0, internal.jobs.prefix.released, {
      jobId,
      reason,
      handed: handed + items.length,
    });
    return;
  }
  if (handed + items.length === 0) await failJob(ctx, jobId, reason);
  else await enqueue(ctx, jobId);
}

/** `release`, continued. */
export const released = internalMutation({
  args: { jobId: v.id("jobs"), reason: v.string(), handed: v.number() },
  returns: v.null(),
  handler: async (ctx, { jobId, reason, handed }) => {
    await release(ctx, jobId, reason, handed);
    return null;
  },
});
