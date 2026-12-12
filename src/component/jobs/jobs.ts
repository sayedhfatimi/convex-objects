import { Workpool } from "@convex-dev/workpool";
import {
  paginationOptsValidator,
  paginationResultValidator,
} from "convex/server";
import { v } from "convex/values";
import { prefixRange } from "../../shared/keys.js";
import type {
  JobItem,
  JobKind,
  JobStatus,
  ObjectId,
  RuntimeConfig,
} from "../../shared/types.js";
import {
  vJobItem,
  vJobItemStatus,
  vJobStatus,
} from "../../shared/validators.js";
import { components, internal } from "../_generated/api.js";
import type { Doc, Id } from "../_generated/dataModel.js";
import {
  type MutationCtx,
  type QueryCtx,
  query,
} from "../_generated/server.js";
import { RETRY } from "../verify.js";

/** The mark on a register cursor saved for `prefixRange`'s exact range. */
const EXACT = "exact:";

/**
 * Where a prefix job's next register page starts: the range to read, the
 * `paginate` cursor and how to save the next one. Since 0.3.0 the range
 * ends at the prefix's exact successor (`prefixRange`), and the cursor is
 * saved marked. A job that was paging when 0.3.0 was deployed holds an
 * unmarked cursor of 0.2.1's range, `[prefix, prefix + U+10FFFF)`, which
 * Convex refuses for any other range: it finishes on that range.
 */
export function registerPage(prefix: string, saved: string | undefined) {
  const legacy = saved !== undefined && !saved.startsWith(EXACT);
  return {
    range: legacy
      ? { gte: prefix, lt: `${prefix}\u{10FFFF}` }
      : prefixRange(prefix),
    cursor:
      saved === undefined || legacy
        ? (saved ?? null)
        : saved.slice(EXACT.length),
    save: (cursor: string) => (legacy ? cursor : `${EXACT}${cursor}`),
  };
}

/**
 * Jobs: background work over many objects or long transfers (copies,
 * moves, URL transfers, adoption, prefix deletes), as rows in `jobs` and one `jobItems` row per
 * object. A copy or move item's work runs as pool steps on the `transfer`
 * pool, with retries; a URL transfer runs inline in the caller's action
 * (`urls.ts`), its job row a record of it. Every state change is a
 * mutation, so progress is readable mid-run (`status`). A paged job
 * enumerates its objects a page at a time, reading the next page only once
 * the last one's items have settled. No job row ever holds a URL, a header
 * or a credential.
 */

/** Transfers: long streams and multipart parts, kept apart from verifications and hooks. */
export const transferPool = new Workpool(components.transfer, {
  maxParallelism: 5,
});

/** Items in one of these still have work to do. */
const ACTIVE = ["queued", "running"] as const;

/** Starts a job row: `running`, nothing done yet, recording the config it runs under. */
export async function createJob(
  ctx: MutationCtx,
  kind: JobKind,
  configHash: string,
  params: Record<string, unknown>,
): Promise<Id<"jobs">> {
  return await ctx.db.insert("jobs", {
    kind,
    status: "running",
    params,
    configHash,
    progress: { objects: 0, bytes: 0, failed: 0 },
    createdAt: Date.now(),
  });
}

export { assertPrefix } from "../config.js";

/** Ends a job that can't go on: `failed` with the reason (a step's retries ran out). */
export async function failJob(
  ctx: MutationCtx,
  jobId: Id<"jobs">,
  reason: string,
): Promise<void> {
  const job = await ctx.db.get(jobId);
  if (job?.status !== "running") return;
  await ctx.db.patch(jobId, {
    status: "failed",
    error: reason,
    finishedAt: Date.now(),
  });
}

/** Adds a queued item to a job. */
export async function insertItem(
  ctx: MutationCtx,
  jobId: Id<"jobs">,
  fields: {
    key: string;
    objectId?: Id<"objects">;
    destId?: Id<"objects">;
    destKey?: string;
    /** An inline URL transfer's item starts `running`. */
    status?: "running";
    size?: number;
    srcStore?: string;
    srcEtag?: string;
    srcType?: string | null;
  },
): Promise<Id<"jobItems">> {
  return await ctx.db.insert("jobItems", {
    jobId,
    status: "queued",
    etags: [],
    bytesDone: 0,
    ...fields,
  });
}

/**
 * Queues an item's next pool step (`jobs/steps.step`), with retries; its
 * `onComplete` fails the item once they run out, and the job carries on.
 */
export async function enqueueStep(
  ctx: MutationCtx,
  item: Id<"jobItems">,
): Promise<void> {
  await transferPool.enqueueAction(
    ctx,
    internal.jobs.steps.step,
    { item },
    {
      retry: RETRY,
      onComplete: internal.jobs.steps.stepFinished,
      context: { item },
    },
  );
}

/** The config a job was started under, by its recorded hash; `null` if it is gone. */
export async function jobConfig(
  ctx: Pick<QueryCtx, "db">,
  job: Pick<Doc<"jobs">, "configHash">,
): Promise<RuntimeConfig | null> {
  const row = await ctx.db
    .query("config")
    .withIndex("by_hash", (q) => q.eq("hash", job.configHash))
    .first();
  return row?.config ?? null;
}

/**
 * Settles an item for good: `done` (its object counted, its bytes added to
 * what earlier parts counted), `failed` or `missing` (the object was gone),
 * with the reason. An item already settled is left alone, so a step's
 * retry and its `onComplete` can't count it twice. Then the job moves on.
 */
export async function settleItem(
  ctx: MutationCtx,
  id: Id<"jobItems">,
  outcome:
    | { status: "done"; bytes: number }
    | { status: "failed" | "missing"; error: string },
): Promise<void> {
  const item = await ctx.db.get(id);
  if (item === null || !(ACTIVE as readonly string[]).includes(item.status)) {
    return;
  }
  const job = await ctx.db.get(item.jobId);
  if (outcome.status === "done") {
    await ctx.db.patch(id, { status: "done", bytesDone: outcome.bytes });
    if (job !== null) {
      await ctx.db.patch(job._id, {
        progress: {
          ...job.progress,
          objects: job.progress.objects + 1,
          bytes:
            job.progress.bytes + Math.max(0, outcome.bytes - item.bytesDone),
        },
      });
    }
  } else {
    await ctx.db.patch(id, { status: outcome.status, error: outcome.error });
    if (job !== null && outcome.status === "failed") {
      await ctx.db.patch(job._id, {
        progress: { ...job.progress, failed: job.progress.failed + 1 },
      });
    }
  }
  if (job !== null) await advance(ctx, job._id);
}

/** Adds bytes a part moved to its item and its job, as they land. */
export async function addBytes(
  ctx: MutationCtx,
  item: Doc<"jobItems">,
  bytes: number,
): Promise<void> {
  const job = await ctx.db.get(item.jobId);
  if (job === null) return;
  await ctx.db.patch(job._id, {
    progress: { ...job.progress, bytes: job.progress.bytes + bytes },
  });
}

/**
 * Moves a job on once none of its items has work left: reads the next page
 * if there is one (`cursor`), else finishes it. Called after each item
 * settles and after a page that queued nothing.
 */
export async function advance(
  ctx: MutationCtx,
  jobId: Id<"jobs">,
): Promise<void> {
  const job = await ctx.db.get(jobId);
  if (job?.status !== "running") return;
  for (const status of ACTIVE) {
    const busy = await ctx.db
      .query("jobItems")
      .withIndex("by_job_status", (q) =>
        q.eq("jobId", jobId).eq("status", status),
      )
      .first();
    if (busy !== null) return;
  }
  if (job.cursor !== undefined) {
    await ctx.scheduler.runAfter(0, internal.jobs.copy.page, { jobId });
    return;
  }
  await finishJob(ctx, job);
}

/**
 * Finishes a job: `failed` when it had items and none was done (with the
 * first one's reason), else `done`.
 */
async function finishJob(ctx: MutationCtx, job: Doc<"jobs">): Promise<void> {
  const done = await ctx.db
    .query("jobItems")
    .withIndex("by_job_status", (q) =>
      q.eq("jobId", job._id).eq("status", "done"),
    )
    .first();
  let error: string | undefined;
  if (done === null) {
    for (const status of ["failed", "missing"] as const) {
      const bad = await ctx.db
        .query("jobItems")
        .withIndex("by_job_status", (q) =>
          q.eq("jobId", job._id).eq("status", status),
        )
        .first();
      if (bad !== null) {
        error = bad.error ?? status;
        break;
      }
    }
  }
  await ctx.db.patch(job._id, {
    status: error === undefined ? "done" : "failed",
    finishedAt: Date.now(),
    ...(error === undefined ? {} : { error }),
  });
}

/** A job's status and progress; `null` for an unknown id. Never its parameters. */
export const status = query({
  args: { jobId: v.string() },
  returns: v.union(v.null(), vJobStatus),
  handler: async (ctx, { jobId }): Promise<JobStatus | null> => {
    const id = ctx.db.normalizeId("jobs", jobId);
    const job = id === null ? null : await ctx.db.get(id);
    if (job === null) return null;
    return {
      id: job._id,
      kind: job.kind,
      status: job.status,
      progress: job.progress,
      createdAt: job.createdAt,
      ...(job.error === undefined ? {} : { error: job.error }),
      ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
    };
  },
});

/** A job's items, optionally of one status, paged. */
export const items = query({
  args: {
    jobId: v.string(),
    status: v.optional(vJobItemStatus),
    paginationOpts: paginationOptsValidator,
  },
  returns: paginationResultValidator(vJobItem),
  handler: async (ctx, { jobId, status, paginationOpts }) => {
    const id = ctx.db.normalizeId("jobs", jobId);
    if (id === null) return { page: [], isDone: true, continueCursor: "" };
    const result = await ctx.db
      .query("jobItems")
      .withIndex("by_job_status", (q) =>
        status === undefined
          ? q.eq("jobId", id)
          : q.eq("jobId", id).eq("status", status),
      )
      .paginate(paginationOpts);
    return {
      ...result,
      page: result.page.map(
        (i): JobItem => ({
          id: i._id,
          key: i.key,
          status: i.status,
          bytesDone: i.bytesDone,
          ...(i.objectId === undefined
            ? {}
            : { objectId: i.objectId as unknown as ObjectId }),
          ...(i.error === undefined ? {} : { error: i.error }),
        }),
      ),
    };
  },
});
