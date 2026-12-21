/**
 * The self-hosted runtime check: runs the probes in
 * `example/convex/backendProbes.ts` on a real self-hosted Convex backend
 * through `bunx --bun convex run`, and checks what each returns, the
 * backend's own function timings (its log stream) and an export with file
 * storage. Exits 1 if any check fails. CI's `backend` job runs it on every
 * PR; locally:
 *
 *   export CO_NETWORK=co-net
 *   export S3_TEST_TARGETS="$(scripts/s3-up.sh | sed -n 's/^S3_TEST_TARGETS=//p')"
 *   scripts/convex-up.sh > /tmp/co-convex.env    # the URL and admin key
 *   set -a; . /tmp/co-convex.env; set +a           # (quote the key: it has a |)
 *   scripts/probes-up.sh | grep -v '^EXAMPLE_' | while IFS='=' read -r name value; do
 *     bunx --bun convex env set "$name" "$value"
 *   done
 *   bunx --bun convex deploy -y
 *   bun example/scripts/backend-probes.ts
 *
 * Env: `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY` (the
 * deployment), `S3_TEST_TARGETS` (its `minio` target takes the adopt
 * probe's keys from here), `BACKEND_SITE_ORIGIN` (the deployment's HTTP
 * routes as the backend itself reaches them; default
 * `http://co-convex:3211`). `BACKEND_PROBES_WAIT_HORIZON=1` also waits out
 * the orphan sweep's horizon (over an hour) to see it delete the abandoned
 * file; CI doesn't.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AwsClient } from "aws4fetch";
import { pattern } from "../convex/probePattern";

const root = resolve(import.meta.dirname, "../..");
const env = process.env;
const url = need("CONVEX_SELF_HOSTED_URL");
const adminKey = need("CONVEX_SELF_HOSTED_ADMIN_KEY");
const siteOrigin = env.BACKEND_SITE_ORIGIN ?? "http://co-convex:3211";
const waitHorizon = env.BACKEND_PROBES_WAIT_HORIZON === "1";
const run = `bp-${Date.now().toString(36)}`;
const MiB = 1024 ** 2;
/** The orphan sweep's horizon for the `backendProbes` mount: (1 s + 1 s) + the hour's margin. */
const HORIZON_MS = 2_000 + 3_600_000;
/**
 * The gate on a mutation's or query's own (user) time: half the backend's
 * 1 s limit, so a slower runner still fails here before it fails in use.
 */
const USER_BUDGET_MS = 500;

function need(name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

// The CLI reads the deployment from this file alone, never a .env.local.
// It holds the admin key: the directory goes on any exit.
const dir = mkdtempSync(join(tmpdir(), "backend-probes-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => process.exit(1));
}
const envFile = join(dir, "deployment.env");
writeFileSync(
  envFile,
  `CONVEX_SELF_HOSTED_URL="${url}"\nCONVEX_SELF_HOSTED_ADMIN_KEY="${adminKey}"\n`,
  { mode: 0o600 },
);

/** Runs a `convex` subcommand; its stdout, or throws with its stderr. */
function convex(sub: string, ...args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(
      "bunx",
      ["--bun", "convex", sub, "--env-file", envFile, ...args],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("close", (code) =>
      code === 0
        ? done(out)
        : fail(new Error(`convex ${sub} ${args[0] ?? ""}: ${err.trim()}`)),
    );
  });
}

/** Runs an app function (or, with `component`, one of that mount's). */
async function call<T>(
  fn: string,
  args: unknown = {},
  component?: string,
): Promise<T> {
  const out = await convex(
    "run",
    ...(component === undefined ? [] : ["--component", component]),
    fn,
    JSON.stringify(args),
  );
  return (out.trim() === "" ? null : JSON.parse(out)) as T;
}

/** A read-only query over a mount's own tables. */
async function inline<T>(component: string, code: string): Promise<T> {
  const out = await convex(
    "run",
    "--component",
    component,
    "--inline-query",
    code,
  );
  // The CLI prints nothing for `null`.
  return (out.trim() === "" ? null : JSON.parse(out)) as T;
}

type LogEntry = {
  kind: string;
  componentPath: string | null;
  identifier: string;
  executionTime: number;
  userExecutionTime: number;
  timestamp: number;
};

/**
 * How long (ms) each run of a function took on the backend since `since`
 * (ms since the epoch), from its log stream: waits until `count` are in.
 * `user` is the time in the function's own code, which is what the 1 s
 * limit on queries and mutations bounds (the backend's
 * `DATABASE_UDF_USER_TIMEOUT`; its syscalls have a separate 15 s), gated at
 * `USER_BUDGET_MS`; `total` adds the syscalls and the commit, recorded but
 * not checked.
 */
async function timings(
  component: string,
  identifier: string,
  since: number,
  count: number,
): Promise<{ total: number; user: number }[]> {
  const found: LogEntry[] = [];
  let cursor = since;
  for (let i = 0; i < 30 && found.length < count; i++) {
    const res = await fetch(
      `${url}/api/stream_function_logs?cursor=${cursor}`,
      {
        headers: { authorization: `Convex ${adminKey}` },
        signal: AbortSignal.timeout(15_000),
      },
    ).catch(() => null);
    if (res?.ok) {
      const body = (await res.json()) as {
        entries: LogEntry[];
        newCursor: number;
      };
      found.push(
        ...body.entries.filter(
          (e) =>
            e.kind === "Completion" &&
            e.componentPath === component &&
            e.identifier === identifier,
        ),
      );
      cursor = body.newCursor;
    }
    if (found.length < count) await sleep(1000);
  }
  return found.map((e) => ({
    total: Math.round(e.executionTime * 1000),
    user: Math.round(e.userExecutionTime * 1000),
  }));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------

type Result = { probe: string; ok: boolean; detail: string };
const results: Result[] = [];

const text = (detail: unknown) =>
  typeof detail === "string" ? detail : JSON.stringify(detail);

function check(probe: string, ok: boolean, detail: unknown): void {
  results.push({ probe, ok, detail: text(detail) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${probe}: ${text(detail)}`);
}

/** A measurement only: logged, never counted. */
function info(probe: string, detail: unknown): void {
  console.log(`INFO  ${probe}: ${text(detail)}`);
}

/** Runs one probe; a throw fails it. */
async function probe(name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (e) {
    check(name, false, e instanceof Error ? e.message : String(e));
  }
}

type Job = {
  status: string;
  progress: { objects: number; bytes: number; failed: number };
};
type Range = { status: number; equal: boolean };

const utf8Order = (keys: string[]) =>
  [...keys].sort((a, b) =>
    Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")),
  );

// ---------------------------------------------------------------------------

/**
 * Waits until the backend takes mutations again after the deploy. A deploy
 * to a fresh backend commits about 5 MB in one transaction, more than the
 * backend's write limit (4 MiB in any 1 s window) on its own, so every
 * mutation in the next second is refused with "Too many writes per second".
 * The backend retries a refused mutation only 4 times, with jittered backoff
 * that can end inside that second, so the first probe failed now and then.
 * Only that refusal is retried, and only here: a probe that hits the limit
 * with its own writes still fails.
 */
async function writesSettled(): Promise<void> {
  const started = Date.now();
  for (let attempt = 1; ; attempt++) {
    try {
      await call("backendProbes:noop");
      info("the deploy's writes settled", {
        attempts: attempt,
        waitedMs: Date.now() - started,
      });
      return;
    } catch (e) {
      const limited =
        e instanceof Error && e.message.includes("Too many writes per second");
      if (!limited || attempt >= 30) throw e;
      await sleep(1000);
    }
  }
}

await probe("the deploy's writes settle", writesSettled);

let convexObject = "";

await probe("links signed in a mutation and a query", async () => {
  const r = await call<{
    putStatus: number;
    status: string;
    getStatus: number;
    bytesEqual: boolean;
  }>("backendProbes:signedLinks");
  check(
    "links signed in a mutation and a query",
    r.putStatus === 200 &&
      r.status === "ready" &&
      r.getStatus === 200 &&
      r.bytesEqual,
    r,
  );
});

await probe("Convex storage upload and ranged read", async () => {
  const r = await call<{
    id: string;
    postStatus: number;
    status: string;
    ranged: Range;
    wholeEqual: boolean;
  }>("backendProbes:convexStorage");
  convexObject = r.id;
  check(
    "Convex storage upload and ranged read",
    r.postStatus === 200 &&
      r.status === "ready" &&
      r.ranged.status === 206 &&
      r.ranged.equal &&
      r.wholeEqual,
    r,
  );
});

await probe("app storage upload from a mutation", async () => {
  const r = await call<{
    id: string;
    postStatus: number;
    status: string;
    key: string | null;
    storageId: string;
    downloadUrl: string | null;
    appUrl: string | null;
    bytesEqual: boolean;
  }>("backendProbes:appStorage");
  check(
    "app storage: createUpload in a mutation, POST, completeUpload, ready",
    r.postStatus === 200 && r.status === "ready" && r.key === r.storageId,
    r,
  );
  check(
    "app storage: downloadUrl is the app's own getUrl",
    r.downloadUrl !== null && r.downloadUrl === r.appUrl && r.bytesEqual,
    { downloadUrl: r.downloadUrl, appUrl: r.appUrl, bytesEqual: r.bytesEqual },
  );
});

await probe("app storage listProvider walk", async () => {
  const r = await call<{ stored: string[]; pages: number[]; listed: string[] }>(
    "backendProbes:appListing",
  );
  check(
    "app storage: listProvider with limit 2 lists all 5 files in pages of at most 2",
    r.pages.every((n) => n <= 2) &&
      r.pages.length >= 3 &&
      r.stored.every((id) => r.listed.includes(id)) &&
      new Set(r.listed).size === r.listed.length,
    r,
  );
});

await probe('redirect: "manual"', async () => {
  const r = await call<{
    status: number;
    type: string;
    location: string | null;
    createFromUrl: string | null;
    copyToUrl: string | null;
  }>("backendProbes:redirects", { url: `${siteOrigin}/probes/redirect` });
  check(
    'redirect: "manual" hands back the 3xx and its Location',
    r.status === 302 && r.location === "https://x.example/y",
    { status: r.status, type: r.type, location: r.location },
  );
  check(
    "a guarded GET follows the redirect by hand",
    r.createFromUrl?.includes("(https://x.example) could not be reached") ===
      true,
    r.createFromUrl ?? "no error",
  );
  check(
    "a guarded upload refuses the redirect",
    r.copyToUrl?.includes("upload links must not redirect") === true,
    r.copyToUrl ?? "no error",
  );
});

await probe("a plainPut upload end to end (MinIO)", async () => {
  const r = await call<{
    kind: string;
    signedHeaders: string;
    putStatus: number;
    status: string;
    size: number | null;
    declaredSize: number;
    contentType: string | null;
  }>("backendProbes:plainPut");
  check(
    "a plainPut upload end to end (MinIO)",
    r.kind === "put" &&
      r.signedHeaders === "host" &&
      r.putStatus === 200 &&
      r.status === "ready" &&
      r.size === r.declaredSize &&
      r.contentType === "text/plain",
    r,
  );
});

await probe("a copy to an exact key with a new type (MinIO)", async () => {
  const r = await call<{
    job: Job;
    key: string | null;
    expectedKey: string;
    status: string | null;
    contentType: string | null;
    sourceType: string | null;
    bytesEqual: boolean;
  }>("backendProbes:copyToKey");
  check(
    "a copy to an exact key with a new type (MinIO)",
    r.job.status === "done" &&
      r.key === r.expectedKey &&
      r.status === "ready" &&
      r.contentType === "text/plain" &&
      r.sourceType === "application/octet-stream" &&
      r.bytesEqual,
    {
      job: r.job.status,
      key: r.key,
      status: r.status,
      contentType: r.contentType,
      sourceType: r.sourceType,
      bytesEqual: r.bytesEqual,
    },
  );
});

for (const [mount, from, to] of [
  ["backendProbes", "quick", "quick2"],
  ["objects", "convex", "local"],
  ["objects", "local", "convex"],
] as const) {
  const name = `move ${from} → ${to} keeps the id`;
  await probe(name, async () => {
    const r = await call<{
      sameId: boolean;
      after: string;
      status: string;
      job: Job;
      bytesEqual: boolean;
    }>("backendProbes:move", { mount, from, to });
    check(
      name,
      r.sameId &&
        r.after === to &&
        r.status === "ready" &&
        r.job.status === "done" &&
        r.bytesEqual,
      {
        sameId: r.sameId,
        after: r.after,
        job: r.job.status,
        bytesEqual: r.bytesEqual,
      },
    );
  });
}

await probe("200 MiB streamed from MinIO into Convex storage", async () => {
  const r = await call<{
    id: string;
    size: number;
    putStatus: number;
    uploaded: string;
    putMs: number;
    job: Job;
    moveMs: number;
    after: { id: string; store: string; status: string; size: number } | null;
    ranges: Range[];
  }>("backendProbes:bigMove", { mib: 200 });
  check(
    "200 MiB streamed from MinIO into Convex storage",
    r.putStatus === 200 &&
      r.uploaded === "ready" &&
      r.job.status === "done" &&
      r.job.progress.bytes === 200 * MiB &&
      r.after?.id === r.id &&
      r.after.store === "quick" &&
      r.after.size === 200 * MiB &&
      r.ranges.length === 3 &&
      r.ranges.every((x) => x.status === 206 && x.equal),
    {
      putMs: r.putMs,
      moveMs: r.moveMs,
      job: r.job,
      after: r.after,
      ranges: r.ranges,
    },
  );
});

// One file stays in the probes' Convex storage, held by its row.
let held = "";
await probe("_creationTime ties", async () => {
  const ids = await call<string[]>("backendProbes:concurrentPuts", {
    count: 50,
  });
  const times = await inline<number[]>(
    "backendProbes",
    `const ids = ${JSON.stringify(ids)};
     const rows = await Promise.all(ids.map((id) => ctx.db.get(id)));
     const files = await Promise.all(rows.map((r) => ctx.db.system.get(r.key)));
     return files.map((f) => f._creationTime);`,
  );
  held = ids[0] as string;
  await call("backendProbes:deleteAll", {
    mount: "backendProbes",
    ids: ids.slice(1),
  });
  // The sweep pages safely through ties of up to 100.
  info("_creationTime ties (50 files stored at once)", {
    files: times.length,
    distinctCreationTimes: new Set(times).size,
    distinctMilliseconds: new Set(times.map(Math.floor)).size,
  });
});

await probe("orphan sweep over _storage by_creation_time", async () => {
  const { id, storageId } = await call<{ id: string; storageId: string }>(
    "backendProbes:abandonUpload",
  );
  // The unreported upload is dropped once its 1 s pendingTtl and link are over.
  let row: unknown = "pending";
  for (let i = 0; i < 60 && row !== null; i++) {
    await sleep(1000);
    row = await inline<unknown>(
      "backendProbes",
      `return await ctx.db.get(${JSON.stringify(id)});`,
    );
  }
  check(
    "an unreported Convex upload is dropped at its pendingTtl",
    row === null,
    {
      id,
      row,
    },
  );
  // A sweep run now: nothing is past the horizon, so it schedules the next
  // run for when the oldest unchecked file reaches it.
  const sweptAfter = Date.now();
  await call("orphans:sweep", {}, "backendProbes");
  const state = await inline<{
    guard: { checkedThrough: number; at?: number } | null;
    first: { _id: string; _creationTime: number } | null;
    abandoned: number | null;
  }>(
    "backendProbes",
    `const guard = await ctx.db.query("storageSweep").first();
     const first = await ctx.db.system.query("_storage")
       .withIndex("by_creation_time", (q) => q.gt("_creationTime", guard?.checkedThrough ?? 0))
       .first();
     const file = await ctx.db.system.get(${JSON.stringify(storageId)});
     return { guard, first, abandoned: file?._creationTime ?? null };`,
  );
  // The sweep schedules at the horizon of the oldest file it has not
  // checked. Another probe's file can be that one and be deleted before
  // `state` is read (deletes run after the row goes), so the check is a
  // range: no earlier than the run (nothing unchecked is past the horizon),
  // no later than the abandoned file's own horizon (it is unchecked).
  const at = state.guard?.at;
  const ownHorizon =
    state.abandoned === null
      ? undefined
      : Math.ceil(state.abandoned + HORIZON_MS);
  check(
    "the sweep's indexed range runs and schedules at the horizon",
    at !== undefined &&
      ownHorizon !== undefined &&
      at >= sweptAfter &&
      at <= ownHorizon &&
      state.guard !== null &&
      state.guard.checkedThrough < (state.abandoned ?? 0),
    {
      at,
      sweptAfter,
      ownHorizon,
      oldestUncheckedHorizon:
        state.first === null
          ? null
          : Math.ceil(state.first._creationTime + HORIZON_MS),
      abandonedFileKept: state.abandoned !== null,
    },
  );
  if (!waitHorizon || state.abandoned === null) return;
  // The sweep reaches the abandoned file once it is past the horizon.
  const due = Math.ceil(state.abandoned + HORIZON_MS);
  console.log(
    `waiting ${Math.round((due - Date.now()) / 60_000)} min for the horizon`,
  );
  await sleep(Math.max(0, due - Date.now()) + 5_000);
  let after = { abandoned: true, held: true };
  for (let i = 0; i < 180 && after.abandoned; i++) {
    after = await inline<{ abandoned: boolean; held: boolean }>(
      "backendProbes",
      `const row = await ctx.db.get(${JSON.stringify(held)});
       return {
         abandoned: (await ctx.db.system.get(${JSON.stringify(storageId)})) !== null,
         held: row !== null && (await ctx.db.system.get(row.key)) !== null,
       };`,
    );
    if (after.abandoned) await sleep(1000);
  }
  check(
    "past the horizon the sweep deletes the orphan and keeps the held file",
    !after.abandoned && after.held,
    after,
  );
});

await probe("createBatch of 500", async () => {
  const since = Date.now();
  const keys = Array.from({ length: 500 }, (_, i) => `k${i}`);
  const r = await call<{ ms: number; ids: string[] }>(
    "backendProbes:uploadLinks",
    { prefix: `${run}/batch/`, keys, send: false },
  );
  const [t] = await timings("backendProbes", "uploads:createBatch", since, 1);
  check(
    `createBatch of 500 under ${USER_BUDGET_MS} ms`,
    r.ids.length === 500 && t !== undefined && t.user < USER_BUDGET_MS,
    { ids: r.ids.length, roundTripMs: r.ms, backendMs: t },
  );
});

await probe("adopt of 500 keys (register batches of 250)", async () => {
  const targets = JSON.parse(need("S3_TEST_TARGETS")) as {
    name: string;
    endpoint: string;
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
  }[];
  const minio = targets.find((t) => t.name === "minio");
  if (!minio) throw new Error("S3_TEST_TARGETS has no minio target");
  const aws = new AwsClient({
    accessKeyId: minio.accessKeyId,
    secretAccessKey: minio.secretAccessKey,
    service: "s3",
    region: "us-east-1",
    retries: 0,
  });
  const keys = Array.from(
    { length: 500 },
    (_, i) => `backend-probes/${run}/adopt/k${String(i).padStart(3, "0")}`,
  );
  for (let i = 0; i < keys.length; i += 25) {
    await Promise.all(
      keys.slice(i, i + 25).map(async (key) => {
        const res = await aws.fetch(
          `${minio.endpoint}/${minio.bucket}/${key}`,
          {
            method: "PUT",
            body: key,
          },
        );
        if (!res.ok) throw new Error(`PUT ${key}: HTTP ${res.status}`);
      }),
    );
  }
  const owner = `adopt-${run}`;
  const since = Date.now();
  const r = await call<{ job: Job }>("backendProbes:adopt", {
    prefix: `${run}/adopt/`,
    owner,
  });
  const ts = await timings("backendProbes", "jobs/adopt:register", since, 2);
  check(
    `adopt register batches of 250 under ${USER_BUDGET_MS} ms`,
    r.job.status === "done" &&
      r.job.progress.objects === 500 &&
      ts.length === 2 &&
      ts.every((t) => t.user < USER_BUDGET_MS),
    { job: r.job, backendMs: ts },
  );
  const sinceUrls = Date.now();
  const u = await call<{
    ms: number;
    count: number;
    signed: number;
    firstStatus: number | null;
  }>("backendProbes:downloadUrls", { owner });
  const [t] = await timings("backendProbes", "downloads:urls", sinceUrls, 1);
  check(
    `downloadUrls of 500 refs under ${USER_BUDGET_MS} ms`,
    u.count === 500 &&
      u.signed === 500 &&
      u.firstStatus === 200 &&
      t !== undefined &&
      t.user < USER_BUDGET_MS,
    { ...u, backendMs: t },
  );
});

await probe("by_store_key order", async () => {
  // ASCII, a private-use BMP character, fullwidth Ａ (U+FF21) and an emoji
  // (U+1F600): UTF-16 code units put the emoji before the other two, UTF-8
  // bytes after them.
  const keys = ["A", "z", "", "Ａ", "\u{1F600}"];
  const prefix = `${run}/order/`;
  const r = await call<{ putStatuses: number[]; statuses: string[] }>(
    "backendProbes:uploadLinks",
    { prefix, keys, send: true },
  );
  const full = `backend-probes/${prefix}`;
  const read = await inline<string[]>(
    "backendProbes",
    `const rows = await ctx.db.query("objects")
       .withIndex("by_store_key", (q) => q.eq("store", "local")
         .gt("key", ${JSON.stringify(full)})
         .lt("key", ${JSON.stringify(`${full.slice(0, -1)}0`)}))
       .collect();
     return rows.map((r) => r.key);`,
  );
  const got = read.map((k) => k.slice(full.length));
  check(
    "by_store_key reads keys in UTF-8 byte order",
    r.putStatuses.every((s) => s === 200) &&
      r.statuses.every((s) => s === "ready") &&
      JSON.stringify(got) === JSON.stringify(utf8Order(keys)),
    { got, utf8: utf8Order(keys), statuses: r.statuses },
  );
  const report = await call<{ job: Job; items: unknown[] }>(
    "backendProbes:adopt",
    { prefix, owner: "unused", report: true },
  );
  const again = await call<{ job: Job }>("backendProbes:adopt", {
    prefix,
    owner: `order-${run}`,
  });
  check(
    "the adopt merge-join agrees with the provider's listing",
    report.job.status === "done" &&
      report.job.progress.objects === 0 &&
      report.items.length === 0 &&
      again.job.status === "done" &&
      again.job.progress.objects === 0,
    {
      reconcile: report.job.progress,
      missing: report.items.length,
      adopt: again.job.progress,
    },
  );
});

await probe("export with file storage", async () => {
  const zip = join(dir, "snapshot.zip");
  await convex("export", "--include-file-storage", "--path", zip);
  const unzip = (...args: string[]) => {
    const r = spawnSync("unzip", args, { maxBuffer: 64 * MiB });
    if (r.status !== 0) throw new Error(`unzip ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  const entries = unzip("-Z1", zip).toString().split("\n");
  const rows = unzip("-p", zip, "_components/objects/objects/documents.jsonl")
    .toString()
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as { _id: string; key?: string; status: string });
  const row = rows.find((r) => r._id === convexObject);
  const file = `_components/objects/_storage/${row?.key}.bin`;
  const bytes = entries.includes(file)
    ? unzip("-p", zip, file)
    : Buffer.alloc(0);
  check(
    "export holds the component's tables and files",
    entries.includes("_components/objects/_storage/documents.jsonl") &&
      row?.status === "ready" &&
      Buffer.compare(bytes, Buffer.from(pattern(0, 4096))) === 0,
    {
      objectRows: rows.length,
      storageFiles: entries.filter(
        (e) =>
          e.startsWith("_components/objects/_storage/") && e.endsWith(".bin"),
      ).length,
      file,
      fileBytes: bytes.length,
    },
  );
});

const failed = results.filter((r) => !r.ok);
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed${
    failed.length ? `; failed: ${failed.map((f) => f.probe).join(", ")}` : ""
  }`,
);
process.exit(failed.length === 0 ? 0 : 1);
