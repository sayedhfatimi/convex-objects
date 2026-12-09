/// <reference types="vite/client" />
/**
 * The component end to end through `convex-test`, with the real S3 adapter
 * against the MinIO and MaxIO containers `scripts/s3-up.sh` starts (its
 * `S3_TEST_TARGETS`): uploads verified and served, the pending sweep,
 * copies between the two providers (one of 300 MiB, streamed), adoption and
 * the bucket check. Skips itself unless both a `minio` and a `maxio` target
 * are set.
 *
 * Fake timers drive the component's scheduled work (`clock`), starting at
 * the real time: the providers check each signature's time, so no test
 * moves the clock more than a few minutes on. Only the timers and `Date`
 * are faked: streamed fetch bodies need the real `setImmediate`.
 */
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import { resetScript, script } from "../../test/app/script.js";
import {
  clock,
  credentials,
  onDeleted,
  onUploaded,
  type Row,
} from "../../test/harness.js";
import { Objects, type StoreInput } from "../client/index.js";
import { adapterFor } from "../providers/registry.js";
import { resolveTarget } from "../providers/s3/target.js";
import type { AdapterContext, ObjectAdapter } from "../providers/types.js";
import type { ObjectId, ProviderName, StoreConfig } from "../shared/types.js";
import { register } from "../test.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");

/** `S3_TEST_TARGETS`: `[{ name, preset, endpoint, accessKeyId, secretAccessKey, bucket }]`. */
type TestTarget = {
  name: string;
  preset: Exclude<ProviderName, "convex">;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
};

const targets: TestTarget[] = JSON.parse(process.env.S3_TEST_TARGETS ?? "[]");
const minioTarget = targets.find((t) => t.preset === "minio");
const maxioTarget = targets.find((t) => t.preset === "maxio");

const MiB = 1024 * 1024;
const MINUTE = 60_000;
const run = `e2e-${Date.now().toString(36)}`;
/**
 * Each test's own key prefix: every `convexTest` numbers its ids alike, and
 * a second upload to a key MinIO already holds is refused (`If-None-Match`).
 */
let tests = 0;
let prefix = "";

type Db = {
  get(id: string): Promise<Row | null>;
  query(table: string): { collect(): Promise<Row[]> };
};
type InComponent = {
  runInComponent<T>(
    path: string,
    fn: (ctx: { db: Db }) => Promise<T>,
  ): Promise<T>;
};

/** A store on a test target, under this test's own prefix. */
const storeOn = (
  t: TestTarget,
  extra: Partial<StoreInput> = {},
): StoreInput => ({
  provider: t.preset,
  endpoint: t.endpoint,
  bucket: t.bucket,
  keyPrefix: `${prefix}${t.name}/`,
  ...extra,
});

/** `n` bytes of a repeating pattern. */
function pattern(n: number, seed = 1): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 0xff;
  return b;
}

/** `n` bytes as a stream of 1 MiB chunks of `pattern(MiB)`: never all in memory. */
function patternStream(n: number): ReadableStream<Uint8Array> {
  const chunk = pattern(MiB);
  let sent = 0;
  return new ReadableStream({
    pull(c) {
      if (sent >= n) return c.close();
      const size = Math.min(MiB, n - sent);
      c.enqueue(size === MiB ? chunk : chunk.slice(0, size));
      sent += size;
    },
  });
}

/**
 * Sends an upload's bytes as a browser would: the target's headers but not
 * `content-length`, which the runtime sets from the body (`length` sets it
 * for a stream, which has none of its own).
 */
async function sendPut(
  target: { url: string; headers: Record<string, string> },
  body: string | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>,
  length?: number,
): Promise<number> {
  const { "content-length": _, ...headers } = target.headers;
  const res = await fetch(target.url, {
    method: "PUT",
    headers:
      length === undefined
        ? headers
        : { ...headers, "content-length": String(length) },
    body,
    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit);
  await res.body?.cancel();
  return res.status;
}

const signedHeaders = (url: string) =>
  (new URL(url).searchParams.get("X-Amz-SignedHeaders") ?? "").split(";");

/** A convex-test app with the component on the real S3 adapter, its credentials each store's target's. */
function setup(stores: Record<string, StoreInput>) {
  const byStore = new Map<string, TestTarget>();
  for (const [name, s] of Object.entries(stores)) {
    const target = targets.find((x) => x.endpoint === s.endpoint);
    if (target) byStore.set(name, target);
  }
  script.respond = ({ store }) => {
    const target = byStore.get(store);
    return target
      ? {
          accessKeyId: target.accessKeyId,
          secretAccessKey: target.secretAccessKey,
        }
      : null;
  };
  const t = convexTest(appSchema, appModules);
  const component = register(t, "objects");
  const objects = new Objects(component, {
    credentials,
    stores,
    onUploaded,
    onDeleted,
  });
  const inComponent = <T>(fn: (ctx: { db: Db }) => Promise<T>) =>
    (t as unknown as InComponent).runInComponent("objects", fn);
  const row = (id: string) => inComponent((ctx) => ctx.db.get(id));
  const rows = (table: string) =>
    inComponent((ctx) => ctx.db.query(table).collect());
  const { settle, advance } = clock(t);

  /** A store's provider, to put and look at bytes directly (by full key). */
  const provider = (
    name: string,
  ): { adapter: ObjectAdapter; ctx: AdapterContext } => {
    const target = byStore.get(name) as TestTarget;
    const config = {
      ...(stores[name] as StoreInput),
      keyPrefix: "",
    } as StoreConfig;
    return {
      adapter: adapterFor(config),
      ctx: {
        target: resolveTarget(
          config,
          {
            accessKeyId: target.accessKeyId,
            secretAccessKey: target.secretAccessKey,
          },
          name,
        ),
      },
    };
  };

  /** A `ready` object of `body`, uploaded through its signed PUT and verified. */
  const ready = async (store: string, body: string, contentType: string) => {
    const { id, target } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store,
        owner: "user_1",
        contentType,
        size: body.length,
      }),
    );
    if (target.kind !== "put") {
      throw new Error(`expected a put, got ${target.kind}`);
    }
    expect(await sendPut(target, body)).toBe(200);
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    return id;
  };

  /** What a fresh download link for `id` serves, as text. */
  const read = async (id: string) => {
    const url = await t.run((ctx) => objects.downloadUrl(ctx, id as ObjectId));
    if (url === null) throw new Error(`no link for ${id}`);
    return await (await fetch(url)).text();
  };

  return { t, objects, row, rows, provider, ready, read, settle, advance };
}

beforeEach(() => {
  resetScript();
  prefix = `${run}/${++tests}/`;
  vi.useFakeTimers({
    now: Date.now(),
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

if (!minioTarget || !maxioTarget) {
  // CI sets REQUIRE_S3_TARGETS=1: there a missing target fails the run.
  if (process.env.REQUIRE_S3_TARGETS === "1") {
    test("end to end needs a minio and a maxio target in S3_TEST_TARGETS", () => {
      expect.fail(
        "REQUIRE_S3_TARGETS=1, but S3_TEST_TARGETS lacks a minio or a maxio target",
      );
    });
  } else {
    test.skip("end to end (set S3_TEST_TARGETS with a minio and a maxio target)", () => {});
  }
}

describe.runIf(minioTarget && maxioTarget)(
  "end to end on MinIO and MaxIO",
  () => {
    const minio = minioTarget as TestTarget;
    const maxio = maxioTarget as TestTarget;
    const on = { minio: () => minio, maxio: () => maxio };

    test.each(["minio", "maxio"] as const)(
      "upload, verify and download on %s",
      async (name) => {
        const h = setup({ files: storeOn(on[name]()) });
        const body = "hello from the end-to-end suite";
        const id = await h.ready("files", body, "text/plain");
        expect(await h.row(id)).toMatchObject({
          status: "ready",
          size: body.length,
          contentType: "text/plain",
        });
        expect(script.uploaded).toMatchObject([
          { id, store: "files", replaced: false },
        ]);
        expect(await h.read(id)).toBe(body);
      },
    );

    test("MinIO: the signed content type is enforced", async () => {
      const h = setup({ files: storeOn(minio) });
      const { target } = await h.t.run((ctx) =>
        h.objects.createUpload(ctx, {
          store: "files",
          owner: "user_1",
          contentType: "image/png",
          size: 4,
        }),
      );
      if (target.kind !== "put") throw new Error("expected a put");
      expect(signedHeaders(target.url)).toContain("content-type");
      const html = {
        ...target,
        headers: { ...target.headers, "content-type": "text/html" },
      };
      expect(await sendPut(html, "<b/>")).toBe(403);
    });

    test("MaxIO: signed content type is not claimed", async () => {
      const h = setup({ files: storeOn(maxio) });
      const { id, target } = await h.t.run((ctx) =>
        h.objects.createUpload(ctx, {
          store: "files",
          owner: "user_1",
          contentType: "image/png",
          size: 4,
        }),
      );
      if (target.kind !== "put") throw new Error("expected a put");
      // MaxIO refuses a presigned PUT signing anything but `host`: the link
      // claims no header, so another type goes in, and verification refuses it.
      expect(signedHeaders(target.url)).toEqual(["host"]);
      const html = {
        ...target,
        headers: { ...target.headers, "content-type": "text/html" },
      };
      expect(await sendPut(html, "<b/>")).toBe(200);
      await h.t.run((ctx) => h.objects.completeUpload(ctx, { id }));
      await h.settle();
      expect(await h.row(id)).toMatchObject({
        status: "failed",
        failure: "stored as text/html, declared as image/png",
      });
      const { adapter, ctx } = h.provider("files");
      expect(await adapter.head(ctx, `${prefix}maxio/${id}`)).toBeNull();
    });

    test("the sweep accepts an unreported upload and deletes a wrong one at pendingTtl", async () => {
      const h = setup({
        files: storeOn(maxio, { pendingTtl: "1m", uploadTtl: "1m" }),
      });
      const create = (contentType: string) =>
        h.t.run((ctx) =>
          h.objects.createUpload(ctx, {
            store: "files",
            owner: "user_1",
            contentType,
            size: 5,
          }),
        );
      const good = await create("text/plain");
      const bad = await create("image/png");
      const nothing = await create("text/plain");
      for (const [up, type] of [
        [good, "text/plain"],
        [bad, "text/html"],
      ] as const) {
        if (up.target.kind !== "put") throw new Error("expected a put");
        const target = {
          ...up.target,
          headers: { ...up.target.headers, "content-type": type },
        };
        expect(await sendPut(target, "hello")).toBe(200);
      }
      // Nobody reports any of them: the sweep settles each once its link is over.
      await h.advance(3 * MINUTE);
      expect(await h.row(good.id)).toMatchObject({ status: "ready", size: 5 });
      expect(script.uploaded).toMatchObject([{ id: good.id }]);
      const { adapter, ctx } = h.provider("files");
      expect(await adapter.head(ctx, `${prefix}maxio/${bad.id}`)).toBeNull();
      for (const id of [bad.id, nothing.id]) {
        expect((await h.row(id))?.status ?? "gone").not.toBe("ready");
      }
    });

    test("copy and move between MinIO and MaxIO keep the bytes", async () => {
      const h = setup({ a: storeOn(minio), b: storeOn(maxio) });
      const body = "between two providers";
      const id = await h.ready("a", body, "text/plain");
      const jobId = await h.t.run((ctx) =>
        h.objects.copy(ctx, { from: id, to: { store: "b" } }),
      );
      await h.settle();
      expect(await h.t.run((ctx) => h.objects.job(ctx, jobId))).toMatchObject({
        status: "done",
        progress: { objects: 1, bytes: body.length, failed: 0 },
      });
      const copy = (await h.rows("objects")).find(
        (r) => r.store === "b",
      ) as Row;
      expect(copy).toMatchObject({ status: "ready", origin: "copy" });
      expect(await h.read(copy._id)).toBe(body);
      // A move back keeps the copy's id; its MaxIO bytes are deleted.
      const moveId = await h.t.run((ctx) =>
        h.objects.move(ctx, { from: copy._id as ObjectId, to: { store: "a" } }),
      );
      await h.settle();
      expect(await h.t.run((ctx) => h.objects.job(ctx, moveId))).toMatchObject({
        status: "done",
      });
      expect(await h.row(copy._id)).toMatchObject({
        store: "a",
        status: "ready",
      });
      expect(await h.read(copy._id)).toBe(body);
      const b = h.provider("b");
      expect(await b.adapter.head(b.ctx, copy.key as string)).toBeNull();
    });

    test("a 300 MiB copy from MinIO to MaxIO streams through one action", {
      timeout: 300_000,
    }, async () => {
      const size = 300 * MiB;
      const h = setup({
        a: storeOn(minio, { multipartThreshold: "1 GiB", maxSize: "1 GiB" }),
        b: storeOn(maxio, { maxSize: "1 GiB" }),
      });
      const { id, target } = await h.t.run((ctx) =>
        h.objects.createUpload(ctx, {
          store: "a",
          owner: "user_1",
          contentType: "application/octet-stream",
          size,
        }),
      );
      if (target.kind !== "put") throw new Error("expected a put");
      expect(await sendPut(target, patternStream(size), size)).toBe(200);
      await h.t.run((ctx) => h.objects.completeUpload(ctx, { id }));
      await h.settle();
      expect(await h.row(id)).toMatchObject({ status: "ready", size });
      const jobId = await h.t.run((ctx) =>
        h.objects.copy(ctx, { from: id, to: { store: "b" } }),
      );
      await h.settle();
      expect(await h.t.run((ctx) => h.objects.job(ctx, jobId))).toMatchObject({
        status: "done",
        progress: { objects: 1, bytes: size, failed: 0 },
      });
      const copy = (await h.rows("objects")).find(
        (r) => r.store === "b",
      ) as Row;
      expect(copy).toMatchObject({ status: "ready", size });
      const b = h.provider("b");
      expect((await b.adapter.head(b.ctx, copy.key as string))?.size).toBe(
        size,
      );
      // The last MiB read back is the pattern's.
      const tail = await b.adapter.get(b.ctx, copy.key as string, {
        range: [size - MiB, size - 1],
      });
      expect(new Uint8Array(await tail.arrayBuffer())).toEqual(pattern(MiB));
      await h.t.run((ctx) =>
        h.objects.deleteMany(ctx, [id, copy._id as ObjectId]),
      );
      await h.settle();
      const a = h.provider("a");
      expect(await a.adapter.head(a.ctx, `${prefix}minio/${id}`)).toBeNull();
      expect(await b.adapter.head(b.ctx, copy.key as string)).toBeNull();
    });

    test.each(["minio", "maxio"] as const)(
      "adopt on %s registers each key under a prefix exactly, once",
      async (name) => {
        const h = setup({ files: storeOn(on[name]()) });
        const { adapter, ctx } = h.provider("files");
        const keys = [
          "adopt/venue=binance/a b+c.txt",
          "adopt/café ✓.txt",
          "adopt/z",
        ];
        for (const k of keys) {
          await adapter.put(ctx, `${prefix}${name}/${k}`, "adopted", {
            contentLength: 7,
          });
        }
        const adopt = () =>
          h.t.run((ctx) =>
            h.objects.adopt(ctx, {
              store: "files",
              prefix: `${prefix}${name}/adopt/`,
              owner: "system",
            }),
          );
        const first = await adopt();
        await h.settle();
        expect(await h.t.run((ctx) => h.objects.job(ctx, first))).toMatchObject(
          {
            status: "done",
            progress: { objects: 3, bytes: 21 },
          },
        );
        const registered = (await h.rows("objects"))
          .map((r) => r.key as string)
          .sort();
        expect(registered).toEqual(
          keys.map((k) => `${prefix}${name}/${k}`).sort(),
        );
        const second = await adopt();
        await h.settle();
        expect(
          await h.t.run((ctx) => h.objects.job(ctx, second)),
        ).toMatchObject({ status: "done", progress: { objects: 0 } });
        expect(await h.rows("objects")).toHaveLength(3);
      },
    );

    test.each(["minio", "maxio"] as const)(
      "the bucket check on %s passes credentials and bucket",
      async (name) => {
        const h = setup({ files: storeOn(on[name]()) });
        const report = await h.t.action((ctx) =>
          h.objects.check(ctx, { store: "files", origins: [] }),
        );
        expect(report.store).toBe("files");
        const byName = Object.fromEntries(
          report.checks.map((c) => [c.name, c]),
        );
        expect(byName.credentials?.ok).toBe(true);
        expect(byName.bucket?.ok).toBe(true);
      },
    );
  },
);
