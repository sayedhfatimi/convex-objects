/**
 * The self-hosted runtime check CI runs on every PR
 * (`example/scripts/backend-probes.ts` drives these against a real
 * self-hosted backend; see the `backend` job in `.github/workflows/ci.yml`).
 * Every function is INTERNAL. Two mounts are used:
 *
 * - `objects` (the example app's own, `objects.ts`): links signed in a
 *   mutation and a query and used with `fetch`, a Convex-storage upload and
 *   ranged read, URL transfers against a redirect.
 * - `backendProbes` (below): Convex stores with a 1 s `pendingTtl` and
 *   `uploadTtl` (so the orphan sweep's horizon is as short as it gets), and
 *   the MinIO store with room for 200 MiB in one PUT.
 *
 * The owner of every probe object is the app's own `probes` user: these
 * functions have no caller identity, and nothing here takes an owner from
 * its arguments, except the adopt probe's per-run owner name.
 */
import { v } from "convex/values";
import {
  type JobStatus,
  type ObjectId,
  Objects,
  type StoreInput,
  type UploadTarget,
} from "../../src/client/index.js";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  type ActionCtx,
  internalAction,
  internalMutation,
  internalQuery,
} from "./_generated/server";
import { objects } from "./objects";
import { pattern } from "./probePattern";

const OWNER = "probes";
const MiB = 1024 ** 2;
const env = process.env;

const quick = {
  provider: "convex",
  maxSize: "1 GiB",
  pendingTtl: "1s",
  uploadTtl: "1s",
} as const;

/** The `backendProbes` mount's stores; `local` is the MinIO container, as `objects.ts` declares it. */
const stores: Record<string, StoreInput> = {
  quick,
  quick2: quick,
  ...(env.LOCAL_S3_ENDPOINT && env.LOCAL_S3_BUCKET
    ? {
        local: {
          provider: "minio",
          endpoint: env.LOCAL_S3_ENDPOINT,
          bucket: env.LOCAL_S3_BUCKET,
          keyPrefix: "backend-probes/",
          maxSize: "1 GiB",
          multipartThreshold: "1 GiB",
        },
      }
    : {}),
};

export const probeObjects = new Objects(components.backendProbes, {
  credentials: internal.objects.credentials,
  stores,
});

const instances = { objects, backendProbes: probeObjects };
const vMount = v.union(v.literal("objects"), v.literal("backendProbes"));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until the object is no longer `pending` (or `replacing`). */
async function settled(
  ctx: ActionCtx,
  o: Objects,
  id: ObjectId,
  timeoutMs = 120_000,
): Promise<string> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const info = await o.get(ctx, id);
    if (info === null) return "gone";
    if (info.status !== "pending" && info.status !== "replacing") {
      return info.status;
    }
    if (Date.now() > until) throw new Error(`${id} still ${info.status}`);
    await sleep(250);
  }
}

/** Polls a job until it is no longer `running`. */
async function finished(
  ctx: ActionCtx,
  o: Objects,
  jobId: string,
  timeoutMs = 600_000,
): Promise<JobStatus> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const job = await o.job(ctx, jobId);
    if (job === null) throw new Error(`job ${jobId} not found`);
    if (job.status !== "running") return job;
    if (Date.now() > until) throw new Error(`job ${jobId} still running`);
    await sleep(500);
  }
}

/** `size` bytes of the pattern as a stream of 1 MiB chunks: never all in memory. */
function patternStream(size: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(c) {
      if (sent >= size) return c.close();
      const n = Math.min(MiB, size - sent);
      c.enqueue(pattern(sent, n));
      sent += n;
    },
  });
}

const equalBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Reads `[start, end]` of a link with a `Range` request: the status and whether the bytes are the pattern's. */
async function rangeMatches(
  url: string,
  start: number,
  end: number,
  headers: Record<string, string> = {},
): Promise<{ status: number; equal: boolean }> {
  const res = await fetch(url, {
    headers: { ...headers, range: `bytes=${start}-${end}` },
  });
  const got = new Uint8Array(await res.arrayBuffer());
  return {
    status: res.status,
    equal: equalBytes(got, pattern(start, end - start + 1)),
  };
}

/**
 * A mutation that writes nothing. The driver runs it until the backend takes
 * mutations again after the deploy's own writes (`writesSettled` in
 * `example/scripts/backend-probes.ts`).
 */
export const noop = internalMutation({
  args: {},
  handler: async (): Promise<null> => null,
});

// ---------------------------------------------------------------------------
// Links signed in a mutation and a query (the `objects` mount, MinIO store).

/** An upload link signed in a mutation. */
type Signed = { id: ObjectId; target: UploadTarget };

export const signUpload = internalMutation({
  args: { size: v.number() },
  handler: async (ctx, { size }): Promise<Signed> =>
    await objects.createUpload(ctx, {
      store: "local",
      owner: OWNER,
      contentType: "text/plain",
      size,
    }),
});

/** A download link signed in a query. */
export const signDownload = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<string | null> =>
    await objects.downloadUrl(ctx, id as ObjectId),
});

export const signedLinks = internalAction({
  args: {},
  handler: async (
    ctx,
  ): Promise<{
    putStatus: number;
    status: string;
    getStatus: number | null;
    bytesEqual: boolean;
  }> => {
    const body = `signed in a mutation at ${new Date().toISOString()}`;
    const { id, target } = await ctx.runMutation(
      internal.backendProbes.signUpload,
      { size: body.length },
    );
    if (target.kind !== "put") throw new Error(`a ${target.kind} target`);
    const { "content-length": _, ...headers } = target.headers;
    const put = await fetch(target.url, { method: "PUT", headers, body });
    await put.body?.cancel();
    await objects.completeUpload(ctx, { id });
    const status = await settled(ctx, objects, id);
    const url = await ctx.runQuery(internal.backendProbes.signDownload, { id });
    const got = url === null ? null : await fetch(url);
    const text = got === null ? null : await got.text();
    await objects.delete(ctx, id);
    return {
      putStatus: put.status,
      status,
      getStatus: got?.status ?? null,
      bytesEqual: text === body,
    };
  },
});

// ---------------------------------------------------------------------------
// Convex storage: an upload through the component and a ranged read.

export const signConvexUpload = internalMutation({
  args: { size: v.number() },
  handler: async (ctx, { size }): Promise<Signed> =>
    await objects.createUpload(ctx, {
      store: "convex",
      owner: OWNER,
      contentType: "application/octet-stream",
      size,
    }),
});

export const convexStorage = internalAction({
  args: {},
  handler: async (
    ctx,
  ): Promise<{
    id: string;
    postStatus: number;
    status: string;
    ranged: { status: number; equal: boolean };
    wholeEqual: boolean;
  }> => {
    const size = 4096;
    const { id, target } = await ctx.runMutation(
      internal.backendProbes.signConvexUpload,
      { size },
    );
    if (target.kind !== "convex") throw new Error(`a ${target.kind} target`);
    const post = await fetch(target.url, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: pattern(0, size),
    });
    const { storageId } = (await post.json()) as { storageId: string };
    await objects.completeUpload(ctx, { id, storageId });
    const status = await settled(ctx, objects, id);
    const link = await objects.read(ctx, id);
    if (link === null) throw new Error(`${id} has no link`);
    const ranged = await rangeMatches(link.url, 100, 199, link.headers);
    const url = await ctx.runQuery(internal.backendProbes.signDownload, { id });
    const whole =
      url === null
        ? null
        : new Uint8Array(await (await fetch(url)).arrayBuffer());
    // Kept: the export probe looks for this mount's files.
    return {
      id,
      postStatus: post.status,
      status,
      ranged,
      wholeEqual: whole !== null && equalBytes(whole, pattern(0, size)),
    };
  },
});

// ---------------------------------------------------------------------------
// The app's own file storage (`app` store): the upload URL comes from a
// component mutation calling the app's mutation through a function handle.

/** An `app` store's upload, started in a mutation: the component calls the app's `uploadUrl` mutation. */
export const signAppUpload = internalMutation({
  args: { size: v.number() },
  handler: async (ctx, { size }): Promise<Signed> =>
    await objects.createUpload(ctx, {
      store: "app",
      owner: OWNER,
      contentType: "application/octet-stream",
      size,
    }),
});

/** The app's own serving URL for a storage id. */
export const appFileUrl = internalQuery({
  args: { storageId: v.string() },
  handler: async (ctx, { storageId }): Promise<string | null> =>
    await ctx.storage.getUrl(storageId as Id<"_storage">),
});

/** The component's download link for an `app` object, signed in a query. */
export const appDownloadUrl = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<string | null> =>
    await objects.downloadUrl(ctx, id as ObjectId),
});

export const appStorage = internalAction({
  args: {},
  handler: async (
    ctx,
  ): Promise<{
    id: string;
    postStatus: number;
    status: string;
    key: string | null;
    storageId: string;
    downloadUrl: string | null;
    appUrl: string | null;
    bytesEqual: boolean;
  }> => {
    const size = 4096;
    const { id, target } = await ctx.runMutation(
      internal.backendProbes.signAppUpload,
      { size },
    );
    if (target.kind !== "convex") throw new Error(`a ${target.kind} target`);
    const post = await fetch(target.url, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: pattern(0, size),
    });
    const { storageId } = (await post.json()) as { storageId: string };
    await objects.completeUpload(ctx, { id, storageId });
    const status = await settled(ctx, objects, id);
    const info = await objects.get(ctx, id);
    const downloadUrl = await ctx.runQuery(
      internal.backendProbes.appDownloadUrl,
      { id },
    );
    const appUrl = await ctx.runQuery(internal.backendProbes.appFileUrl, {
      storageId,
    });
    const got =
      downloadUrl === null
        ? null
        : new Uint8Array(await (await fetch(downloadUrl)).arrayBuffer());
    await objects.delete(ctx, id);
    return {
      id,
      postStatus: post.status,
      status,
      key: info?.key ?? null,
      storageId,
      downloadUrl,
      appUrl,
      bytesEqual: got !== null && equalBytes(got, pattern(0, size)),
    };
  },
});

/**
 * Five files stored in the app's own storage, then `listProvider` walked
 * with `limit` 2: the pages, and whether every stored file was listed. The
 * files are deleted afterwards.
 */
export const appListing = internalAction({
  args: {},
  handler: async (
    ctx,
  ): Promise<{ stored: string[]; pages: number[]; listed: string[] }> => {
    const stored: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = await ctx.storage.store(new Blob([`app listing ${i}`]));
      stored.push(id);
    }
    const pages: number[] = [];
    const listed: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await objects.listProvider(ctx, {
        store: "app",
        prefix: "",
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      });
      pages.push(page.items.length);
      for (const item of page.items) listed.push(item.key);
      cursor = page.cursor;
    } while (cursor !== undefined);
    for (const id of stored) await ctx.storage.delete(id as Id<"_storage">);
    return { stored, pages, listed };
  },
});

// ---------------------------------------------------------------------------
// Adopting the app's own files in place (the `app` store's live run, driven
// by hand with `convex run`): the run's files are POSTed to the app's own
// upload URL (`appStorage:uploadUrl`) with `LIVE_RUN_TYPE` as their type, so
// the owner query can tell them from every other file in the storage.

/** The content type the live run stores its files with; only these are adopted. */
const LIVE_RUN_TYPE = "application/x-convex-objects-live-run";

/** `adopt`'s owner query: the probes user for the live run's files, `null` for every other file. */
export const liveRunOwners = internalQuery({
  args: { store: v.string(), keys: v.array(v.string()) },
  handler: async (ctx, { keys }): Promise<(string | null)[]> =>
    await Promise.all(
      keys.map(async (key) => {
        const id = ctx.db.system.normalizeId("_storage", key);
        const file =
          id === null ? null : await ctx.db.system.get("_storage", id);
        return file?.contentType === LIVE_RUN_TYPE ? OWNER : null;
      }),
    ),
});

/** `reconcile` (with `report`) or `adopt` of the whole `app` store with `liveRunOwners`, then the probes user's `app` objects. */
export const appAdopt = internalAction({
  args: { report: v.boolean() },
  handler: async (ctx, { report }) => {
    const input = { store: "app", prefix: "" };
    const jobId = report
      ? await objects.reconcile(ctx, input)
      : await objects.adopt(ctx, {
          ...input,
          owner: internal.backendProbes.liveRunOwners,
        });
    const job = await finished(ctx, objects, jobId);
    const { page: items } = await objects.jobItems(ctx, jobId, {
      paginationOpts: { numItems: 100, cursor: null },
    });
    const { page } = await objects.list(ctx, {
      owner: OWNER,
      store: "app",
      paginationOpts: { numItems: 100, cursor: null },
    });
    return {
      job,
      items,
      objects: page.map((o) => ({
        id: o.id,
        key: o.key,
        status: o.status,
        origin: o.origin,
        size: o.size,
        contentType: o.contentType,
      })),
    };
  },
});

/** The component's download links for `app` objects, signed in one query. */
export const appDownloadUrls = internalQuery({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, { ids }): Promise<(string | null)[]> =>
    await objects.downloadUrls(ctx, ids as ObjectId[]),
});

/** `register` of a file the app stored itself, for the probes user. */
export const appRegister = internalMutation({
  args: { storageId: v.string() },
  handler: async (ctx, { storageId }): Promise<ObjectId> =>
    await objects.register(ctx, {
      store: "app",
      key: storageId,
      owner: OWNER,
    }),
});

/** `completeUpload` for an `app` upload whose file the caller POSTed. */
export const appComplete = internalMutation({
  args: { id: v.string(), storageId: v.string() },
  handler: async (ctx, { id, storageId }) => {
    await objects.completeUpload(ctx, { id: id as ObjectId, storageId });
  },
});

/** `forget` of an object: a tombstone, its file left where it is. */
export const appForget = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    await objects.forget(ctx, id as ObjectId);
  },
});

/** An object of the example app's mount, as `get` returns it. */
export const appObject = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, { id }) => await objects.get(ctx, id as ObjectId),
});

// ---------------------------------------------------------------------------
// 200 MiB streamed into MinIO, then moved into Convex storage.

export const bigMove = internalAction({
  args: { mib: v.optional(v.number()) },
  handler: async (ctx, { mib = 200 }) => {
    const size = mib * MiB;
    const { id, target } = await probeObjects.createUpload(ctx, {
      store: "local",
      owner: OWNER,
      contentType: "application/octet-stream",
      size,
    });
    if (target.kind !== "put") throw new Error(`a ${target.kind} target`);
    const started = Date.now();
    const put = await fetch(target.url, {
      method: "PUT",
      headers: { ...target.headers, "content-length": String(size) },
      body: patternStream(size),
      duplex: "half",
    } as RequestInit);
    await put.body?.cancel();
    await probeObjects.completeUpload(ctx, { id });
    const uploaded = await settled(ctx, probeObjects, id);
    const putMs = Date.now() - started;
    const moveStarted = Date.now();
    const job = await finished(
      ctx,
      probeObjects,
      await probeObjects.move(ctx, { from: id, to: { store: "quick" } }),
    );
    const moveMs = Date.now() - moveStarted;
    const after = await probeObjects.get(ctx, id);
    const link = await probeObjects.read(ctx, id);
    const checks =
      link === null
        ? []
        : await Promise.all(
            [
              [0, MiB - 1],
              [size / 2, size / 2 + MiB - 1],
              [size - MiB, size - 1],
            ].map(([s, e]) =>
              rangeMatches(link.url, s as number, e as number, link.headers),
            ),
          );
    await probeObjects.delete(ctx, id);
    return {
      id,
      size,
      putStatus: put.status,
      uploaded,
      putMs,
      job,
      moveMs,
      after: after && {
        id: after.id,
        store: after.store,
        status: after.status,
        size: after.size,
      },
      ranges: checks,
    };
  },
});

// ---------------------------------------------------------------------------
// A plain upload link (`plainPut`) and a copy to an exact key (MinIO store).

export const signPlainUpload = internalMutation({
  args: { size: v.number() },
  handler: async (ctx, { size }): Promise<Signed> =>
    await objects.createUpload(ctx, {
      store: "local",
      owner: OWNER,
      contentType: "text/plain",
      size,
      plainPut: true,
    }),
});

/** A `plainPut` upload end to end: sign, `PUT` with only `Content-Type`, complete, read back what the register recorded. */
export const plainPut = internalAction({
  args: {},
  handler: async (
    ctx,
  ): Promise<{
    kind: string;
    signedHeaders: string;
    putStatus: number;
    status: string;
    size: number | null;
    declaredSize: number;
    contentType: string | null;
  }> => {
    const body = `plain link at ${new Date().toISOString()}`;
    const { id, target } = await ctx.runMutation(
      internal.backendProbes.signPlainUpload,
      { size: body.length },
    );
    if (target.kind !== "put") throw new Error(`a ${target.kind} target`);
    const put = await fetch(target.url, {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body,
    });
    await put.body?.cancel();
    await objects.completeUpload(ctx, { id });
    const status = await settled(ctx, objects, id);
    const info = await objects.get(ctx, id);
    await objects.delete(ctx, id);
    return {
      kind: target.kind,
      signedHeaders:
        new URL(target.url).searchParams.get("X-Amz-SignedHeaders") ?? "",
      putStatus: put.status,
      status,
      size: info?.size ?? null,
      declaredSize: body.length,
      contentType: info?.contentType ?? null,
    };
  },
});

/** A copy to an exact key with a new type: the copy's key, type and bytes, and the untouched source. */
export const copyToKey = internalAction({
  args: {},
  handler: async (
    ctx,
  ): Promise<{
    job: JobStatus;
    key: string | null;
    expectedKey: string;
    status: string | null;
    contentType: string | null;
    sourceType: string | null;
    bytesEqual: boolean;
  }> => {
    const body = pattern(0, 4096);
    const source = await objects.put(ctx, {
      store: "local",
      owner: OWNER,
      body: body.buffer,
      contentType: "application/octet-stream",
    });
    const expectedKey = `copy-to-key/${source}.txt`;
    const job = await finished(
      ctx,
      objects,
      await objects.copy(ctx, {
        from: source,
        to: { store: "local", key: expectedKey, contentType: "text/plain" },
      }),
    );
    const ref = { store: "local", key: expectedKey };
    const copy = await objects.get(ctx, ref);
    const link = copy === null ? null : await objects.read(ctx, ref);
    const got =
      link === null
        ? null
        : new Uint8Array(
            await (
              await fetch(link.url, { headers: link.headers })
            ).arrayBuffer(),
          );
    const sourceInfo = await objects.get(ctx, source);
    await objects.delete(ctx, source);
    if (copy !== null) await objects.delete(ctx, copy.id);
    return {
      job,
      key: copy?.key ?? null,
      expectedKey,
      status: copy?.status ?? null,
      contentType: copy?.contentType ?? null,
      sourceType: sourceInfo?.contentType ?? null,
      bytesEqual: got !== null && equalBytes(got, body),
    };
  },
});

// ---------------------------------------------------------------------------
// A move between two stores keeps the id.

export const move = internalAction({
  args: {
    mount: vMount,
    from: v.string(),
    to: v.string(),
    bytes: v.optional(v.number()),
  },
  handler: async (ctx, { mount, from, to, bytes = MiB }) => {
    const o = instances[mount];
    const body = pattern(0, bytes);
    const id = await o.put(ctx, {
      store: from,
      owner: OWNER,
      body: body.buffer,
      contentType: "application/octet-stream",
    });
    const before = await o.get(ctx, id);
    const job = await finished(
      ctx,
      o,
      await o.move(ctx, { from: id, to: { store: to } }),
    );
    const after = await o.get(ctx, id);
    const link = await o.read(ctx, id);
    const got =
      link === null
        ? null
        : new Uint8Array(
            await (
              await fetch(link.url, { headers: link.headers })
            ).arrayBuffer(),
          );
    await o.delete(ctx, id);
    return {
      id,
      before: before?.store ?? null,
      after: after?.store ?? null,
      sameId: after?.id === id,
      status: after?.status ?? null,
      job,
      bytesEqual: got !== null && equalBytes(got, body),
    };
  },
});

// ---------------------------------------------------------------------------
// `redirect: "manual"` in the runtime, and the URL transfers that rely on it.

export const redirects = internalAction({
  args: { url: v.string() },
  handler: async (ctx, { url }) => {
    const raw = await fetch(url, { redirect: "manual" });
    await raw.body?.cancel();
    const failure = async (f: () => Promise<unknown>) => {
      try {
        await f();
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };
    // A GET follows the redirect by hand, to a host that never resolves.
    const createFromUrl = await failure(() =>
      objects.createFromUrl(ctx, {
        store: "local",
        owner: OWNER,
        url,
        allowPrivateNetwork: true,
        contentType: "text/plain",
      }),
    );
    // An upload never follows one.
    const id = await objects.put(ctx, {
      store: "local",
      owner: OWNER,
      body: new TextEncoder().encode("redirect probe").buffer as ArrayBuffer,
      contentType: "text/plain",
    });
    const copyToUrl = await failure(() =>
      objects.copyToUrl(ctx, id, { url, allowPrivateNetwork: true }),
    );
    await objects.delete(ctx, id);
    return {
      status: raw.status,
      type: raw.type,
      location: raw.headers.get("location"),
      createFromUrl,
      copyToUrl,
    };
  },
});

// ---------------------------------------------------------------------------
// The orphan sweep: an upload to Convex storage nobody reports.

export const signQuickUpload = internalMutation({
  args: {},
  handler: async (ctx): Promise<Signed> =>
    await probeObjects.createUpload(ctx, {
      store: "quick",
      owner: OWNER,
      contentType: "text/plain",
      size: 9,
    }),
});

/** Stores a file through an upload link and never reports it: the file is the sweep's to delete. */
export const abandonUpload = internalAction({
  args: {},
  handler: async (ctx): Promise<{ id: string; storageId: string }> => {
    const { id, target } = await ctx.runMutation(
      internal.backendProbes.signQuickUpload,
      {},
    );
    if (target.kind !== "convex") throw new Error(`a ${target.kind} target`);
    const post = await fetch(target.url, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "abandoned",
    });
    const { storageId } = (await post.json()) as { storageId: string };
    return { id, storageId };
  },
});

/** Files stored at once, from one action: whether Convex gives any two one `_creationTime`. */
export const concurrentPuts = internalAction({
  args: { count: v.number() },
  handler: async (ctx, { count }) => {
    return await Promise.all(
      Array.from({ length: count }, (_, i) =>
        probeObjects.put(ctx, {
          store: "quick",
          owner: OWNER,
          body: new TextEncoder().encode(`tie ${i}`).buffer as ArrayBuffer,
          contentType: "text/plain",
        }),
      ),
    );
  },
});

export const deleteAll = internalMutation({
  args: { mount: vMount, ids: v.array(v.string()) },
  handler: async (ctx, { mount, ids }) => {
    await instances[mount].deleteMany(ctx, ids as ObjectId[]);
  },
});

// ---------------------------------------------------------------------------
// Mutation and query budgets, and the register's key order.

/**
 * `uploadLinks` for `keys` under `prefix`, as one `createBatch` mutation
 * (timed from this action); with `send`, each key's own UTF-8 bytes are
 * PUT to it and reported, and each settles.
 */
export const uploadLinks = internalAction({
  args: { prefix: v.string(), keys: v.array(v.string()), send: v.boolean() },
  handler: async (ctx, { prefix, keys, send }) => {
    const started = Date.now();
    const { ids, targets } = await probeObjects.uploadLinks(ctx, {
      store: "local",
      owner: OWNER,
      items: keys.map((k) => ({
        key: `backend-probes/${prefix}${k}`,
        contentType: "text/plain",
        size: new TextEncoder().encode(k).length,
      })),
    });
    const ms = Date.now() - started;
    if (!send) return { ms, ids, putStatuses: [], statuses: [] };
    const putStatuses: number[] = [];
    for (const [i, target] of targets.entries()) {
      if (target.kind !== "put") throw new Error(`a ${target.kind} target`);
      const { "content-length": _, ...headers } = target.headers;
      const res = await fetch(target.url, {
        method: "PUT",
        headers,
        body: keys[i],
      });
      await res.body?.cancel();
      putStatuses.push(res.status);
    }
    await probeObjects.completeUpload(ctx, { ids });
    const statuses: string[] = [];
    for (const id of ids) statuses.push(await settled(ctx, probeObjects, id));
    return { ms, ids, putStatuses, statuses };
  },
});

/** Adopts (or reconciles) what is under `prefix` in the MinIO store, for `owner`. */
export const adopt = internalAction({
  args: {
    prefix: v.string(),
    owner: v.string(),
    report: v.optional(v.boolean()),
  },
  handler: async (ctx, { prefix, owner, report }) => {
    const input = { store: "local", prefix: `backend-probes/${prefix}` };
    const jobId = report
      ? await probeObjects.reconcile(ctx, input)
      : await probeObjects.adopt(ctx, { ...input, owner });
    const job = await finished(ctx, probeObjects, jobId);
    const { page } = await probeObjects.jobItems(ctx, jobId, {
      paginationOpts: { numItems: 100, cursor: null },
    });
    return { job, items: page };
  },
});

/** `downloadUrls` for every object `owner` has in the MinIO store (at most 500), as one query; timed from this action. */
export const downloadUrls = internalAction({
  args: { owner: v.string() },
  handler: async (ctx, { owner }) => {
    const { page } = await probeObjects.list(ctx, {
      owner,
      store: "local",
      paginationOpts: { numItems: 500, cursor: null },
    });
    const ids = page.map((o) => o.id);
    const started = Date.now();
    const links = await probeObjects.downloadUrls(ctx, ids);
    const ms = Date.now() - started;
    const first = links[0];
    const res = first ? await fetch(first) : null;
    await res?.body?.cancel();
    return {
      ms,
      count: ids.length,
      signed: links.filter((l) => l !== null).length,
      firstStatus: res?.status ?? null,
    };
  },
});
