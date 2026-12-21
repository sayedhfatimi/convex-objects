/**
 * Live probes against real stores. Every function here is INTERNAL (the
 * deployment is public); run them with
 * `bunx convex run probes:<name> '<json args>'`.
 *
 * - `putListCopyDelete { store }`: a server-side put to an awkward key
 *   (space, `+`, unicode, `=`), a provider listing, a copy read back byte
 *   for byte, then both deleted. S3 stores only (`appKeys`, `list`): on
 *   `convex` it refuses up front.
 * - `crossProviderMove { from, to, bytes? }`: puts `bytes` (default 1 MiB, at
 *   most 5 MiB) on `from`, moves it to `to`, checks the id is unchanged and
 *   the bytes read back equal, then deletes it. `from` may be `convex`.
 * - `checkAll { origins }`: the read-only bucket check on every S3 store,
 *   with the example page's origins (`http://localhost:5173`).
 * - `adoptPrefix { store, prefix }`: registers what is already under
 *   `prefix` (put files there with the provider's console or `mc` first).
 *
 * The owner of every probe object is the app's own `probes` user: these
 * functions have no caller identity, and nothing here takes an owner from
 * its arguments.
 */
import { v } from "convex/values";
import type {
  CheckReport,
  JobItem,
  JobStatus,
  ObjectId,
  ObjectInfo,
} from "../../src/client/index.js";
import { type ActionCtx, internalAction } from "./_generated/server";
import { objects, providerOf, storeNames } from "./objects";

const OWNER = "probes";
const MiB = 1024 ** 2;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls a job until it is no longer `running`. */
async function finished(
  ctx: ActionCtx,
  jobId: string,
  timeoutMs = 300_000,
): Promise<JobStatus> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const job = await objects.job(ctx, jobId);
    if (job === null) throw new Error(`job ${jobId} not found`);
    if (job.status !== "running") return job;
    if (Date.now() > until) {
      throw new Error(`job ${jobId} still running after ${timeoutMs} ms`);
    }
    await sleep(1000);
  }
}

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** A registered object's bytes, fetched with a fresh signed GET. */
async function bytesOf(ctx: ActionCtx, id: ObjectId): Promise<ArrayBuffer> {
  const link = await objects.read(ctx, id);
  if (link === null) throw new Error(`${id} is not readable`);
  const res = await fetch(link.url, { headers: link.headers });
  if (!res.ok) throw new Error(`GET ${id}: HTTP ${res.status}`);
  return await res.arrayBuffer();
}

export const putListCopyDelete = internalAction({
  args: { store: v.string() },
  handler: async (
    ctx,
    { store },
  ): Promise<{
    key: string;
    listed: string[];
    copy: { job: JobStatus; key?: string; bytesEqual: boolean };
  }> => {
    // App-chosen keys and the provider listing: S3 stores have both.
    const provider = providerOf(store);
    if (provider === undefined) throw new Error(`no store "${store}"`);
    if (provider === "convex" || provider === "app") {
      throw new Error(
        `putListCopyDelete is for S3 stores only (it writes an app-chosen key and lists the bucket): "${store}" is ${provider === "app" ? "the app's own" : "the component's"} Convex file storage`,
      );
    }
    const prefix = `probes/${Date.now()}/`;
    const key = `${prefix}venue=a b+ü.txt`;
    const body = new TextEncoder().encode(
      `convex-objects probe ${new Date().toISOString()}\n`,
    );
    const id = await objects.put(ctx, {
      store,
      owner: OWNER,
      key,
      body: body.buffer as ArrayBuffer,
      contentType: "text/plain",
    });
    const { items } = await objects.listProvider(ctx, { store, prefix });
    const jobId = await objects.copy(ctx, {
      from: id,
      to: { store, keyPrefix: `${prefix}copy/` },
    });
    const job = await finished(ctx, jobId);
    // A one-object copy goes to `to.keyPrefix` + the source key.
    const copy = await objects.getByKey(ctx, store, `${prefix}copy/${key}`);
    const bytesEqual =
      copy?.status === "ready" &&
      (await sha256(await bytesOf(ctx, copy.id))) ===
        (await sha256(body.buffer as ArrayBuffer));
    await objects.deleteMany(ctx, copy === null ? [id] : [id, copy.id]);
    return {
      key,
      listed: items.map((i) => i.key),
      copy: {
        job,
        ...(copy?.key === undefined ? {} : { key: copy.key }),
        bytesEqual,
      },
    };
  },
});

export const crossProviderMove = internalAction({
  args: { from: v.string(), to: v.string(), bytes: v.optional(v.number()) },
  handler: async (
    ctx,
    { from, to, bytes = MiB },
  ): Promise<{
    id: string;
    before: { store: string; key?: string };
    after: { store: string; key?: string };
    job: JobStatus;
    sameId: boolean;
    bytesEqual: boolean;
  }> => {
    if (bytes > 5 * MiB) throw new Error("bytes: at most 5 MiB (put's limit)");
    const body = new Uint8Array(bytes);
    for (let i = 0; i < bytes; i++) body[i] = (i * 31 + 7) & 0xff;
    const id = await objects.put(ctx, {
      store: from,
      owner: OWNER,
      body: body.buffer as ArrayBuffer,
      contentType: "application/octet-stream",
    });
    const before = (await objects.get(ctx, id)) as ObjectInfo;
    const job = await finished(
      ctx,
      await objects.move(ctx, { from: id, to: { store: to } }),
    );
    const after = (await objects.get(ctx, id)) as ObjectInfo;
    const bytesEqual =
      after.store === to &&
      (await sha256(await bytesOf(ctx, id))) ===
        (await sha256(body.buffer as ArrayBuffer));
    await objects.delete(ctx, id);
    return {
      id,
      before: { store: before.store, key: before.key },
      after: { store: after.store, key: after.key },
      job,
      sameId: after.id === id,
      bytesEqual,
    };
  },
});

export const checkAll = internalAction({
  args: { origins: v.array(v.string()) },
  handler: async (
    ctx,
    { origins },
  ): Promise<(CheckReport | { store: string; error: string })[]> => {
    const reports: (CheckReport | { store: string; error: string })[] = [];
    for (const store of storeNames.filter((s) => s !== "convex")) {
      try {
        reports.push(await objects.check(ctx, { store, origins }));
      } catch (e) {
        reports.push({ store, error: (e as Error).message });
      }
    }
    return reports;
  },
});

export const adoptPrefix = internalAction({
  args: { store: v.string(), prefix: v.string() },
  handler: async (
    ctx,
    { store, prefix },
  ): Promise<{ job: JobStatus; items: JobItem[] }> => {
    const jobId = await objects.adopt(ctx, { store, prefix, owner: OWNER });
    const job = await finished(ctx, jobId);
    const { page } = await objects.jobItems(ctx, jobId, {
      paginationOpts: { numItems: 100, cursor: null },
    });
    return { job, items: page };
  },
});
