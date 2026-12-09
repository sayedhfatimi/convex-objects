import { vOnCompleteArgs } from "@convex-dev/workpool";
import { v } from "convex/values";
import { adapterFor } from "../../providers/registry.js";
import { prefixRange } from "../../shared/keys.js";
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
import { configForRow, recordConfig, storeOf } from "../config.js";
import { scrubError, secretsOf } from "../credentials.js";
import {
  DELETABLE,
  enqueueClean,
  finishClean,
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
 * whose cleanup is more than deleting its keys (an open multipart, a key
 * held by another row) or whose key the batch refused, is handed to the
 * per-object delete, which retries until it succeeds.
 */

/** Register rows one page reads. */
export const PAGE = 500;
/** Keys one provider batch delete takes: S3's DeleteObjects limit. */
export const DELETE_BATCH = 1000;
/** Rows per read of a step's batch. */
const LOAD = 250;
/** Rows per settling mutation: each settles a tombstone and queues its hook. */
const SETTLE = 100;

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
    assertPrefix(storeOf(config, name), prefix);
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

/**
 * Reads the next register page (500 rows) of the prefix and starts
 * deleting the job tenant's objects in it: each becomes `deleting` with a
 * `running` item, for the step's batch delete; on a store without
 * `batchDelete` each is deleted as `delete` would (its item done). Reads
 * nothing while the step's batch is full. Returns whether another page may
 * be read now.
 */
export const take = internalMutation({
  args: { jobId: v.id("jobs") },
  returns: v.boolean(),
  handler: async (ctx, { jobId }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null || job.scanned === true) return false;
    const busy = await running(ctx, jobId).take(DELETE_BATCH - PAGE + 1);
    if (busy.length > DELETE_BATCH - PAGE) return false;
    const config = await jobConfig(ctx, job);
    if (config === null) {
      throw new Error(
        `job ${jobId}: the config it was started under is missing`,
      );
    }
    const { store: name, prefix, tenant } = job.params;
    const batched = storeOf(config, name).caps.batchDelete;
    const range = prefixRange(prefix);
    const result = await ctx.db
      .query("objects")
      .withIndex("by_store_key", (q) =>
        q.eq("store", name).gte("key", range.gte).lt("key", range.lt),
      )
      .paginate({ cursor: job.cursor ?? null, numItems: PAGE });
    let handed = 0;
    for (const row of result.page) {
      if (row.key === undefined || row.tenant !== tenant) continue;
      // A move's leftover is the register's own, already deleting.
      if (row.movedTo !== undefined || !DELETABLE.has(row.status)) continue;
      if (batched) {
        await ctx.db.patch(row._id, { status: "deleting", failure: undefined });
      } else {
        await startDelete(ctx, row);
        handed++;
      }
      await ctx.db.insert("jobItems", {
        jobId,
        objectId: row._id,
        key: row.key,
        status: batched ? "running" : "done",
        etags: [],
        bytesDone: 0,
      });
    }
    await ctx.db.patch(jobId, {
      cursor: result.isDone ? undefined : result.continueCursor,
      scanned: result.isDone ? true : undefined,
      progress: { ...job.progress, objects: job.progress.objects + handed },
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
 * per-object delete, which retries until it succeeds. Either way the item
 * is done and counted. An item already settled is left alone.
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
      if (d.id !== undefined) await finishClean(ctx, d.id, d.work);
      await ctx.db.patch(d.item, { status: "done" });
      settled++;
    }
    for (const id of handOver) {
      if (await handOverItem(ctx, id)) settled++;
    }
    await ctx.db.patch(jobId, {
      progress: { ...job.progress, objects: job.progress.objects + settled },
    });
    return null;
  },
});

/** Hands a running item's row to the per-object delete (`enqueueClean`); `false` if it had settled. */
async function handOverItem(
  ctx: MutationCtx,
  id: Id<"jobItems">,
): Promise<boolean> {
  const item = await ctx.db.get(id);
  if (item?.status !== "running") return false;
  const row =
    item.objectId === undefined ? null : await ctx.db.get(item.objectId);
  if (row?.status === "deleting") await enqueueClean(ctx, row._id);
  await ctx.db.patch(id, { status: "done" });
  return true;
}

/** After a step's batch: the next step while the range or a batch has work left, else the job is done. */
export const next = internalMutation({
  args: { jobId: v.id("jobs") },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    const job = await runningJob(ctx, jobId);
    if (job === null) return null;
    const busy = await running(ctx, jobId).first();
    if (busy !== null || job.scanned !== true) {
      await enqueue(ctx, jobId);
      return null;
    }
    await ctx.db.patch(jobId, { status: "done", finishedAt: Date.now() });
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
  for (const item of items) await handOverItem(ctx, item._id);
  await ctx.db.patch(jobId, {
    progress: {
      ...job.progress,
      objects: job.progress.objects + items.length,
    },
  });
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
