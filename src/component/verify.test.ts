/// <reference types="vite/client" />
import { type WorkId, Workpool } from "@convex-dev/workpool";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import {
  resetScript,
  script,
  TEST_CREDENTIALS,
} from "../../test/app/script.js";
import { clock } from "../../test/harness.js";
import { Objects, type ObjectsOptions } from "../client/index.js";
import { createFakeAdapter } from "../providers/fake.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import { type ObjectId, ObjectsError } from "../shared/types.js";
import { register } from "../test.js";
import { components } from "./_generated/api.js";
import { joinEvidence, stillHolds } from "./verify.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");

const credentials = makeFunctionReference<"query">(
  "credentials:get",
) as unknown as ObjectsOptions["credentials"];
const onUploaded = makeFunctionReference<"mutation">(
  "hooks:uploaded",
) as unknown as NonNullable<ObjectsOptions["onUploaded"]>;

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const MiB = 1024 * 1024;

type Row = Record<string, unknown> & { _id: string; status: string };
type Db = {
  get(id: string): Promise<Row | null>;
  delete(id: string): Promise<void>;
  query(table: string): { collect(): Promise<Row[]> };
  system: { query(table: string): { collect(): Promise<Row[]> } };
};
type InComponent = {
  runInComponent<T>(
    path: string,
    fn: (ctx: {
      db: Db;
      storage: { store(blob: Blob): Promise<string> };
    }) => Promise<T>,
  ): Promise<T>;
};

const minio = {
  provider: "minio" as const,
  endpoint: "http://127.0.0.1:9000",
  bucket: "bkt",
};

function setup(stores: ObjectsOptions["stores"]) {
  const fake = createFakeAdapter();
  registerAdapter("s3", fake);
  const t = convexTest(appSchema, appModules);
  const component = register(t, "objects");
  const objects = new Objects(component, { credentials, stores, onUploaded });
  const inComponent = (t as unknown as InComponent).runInComponent.bind(
    t,
    "objects",
  ) as <T>(fn: Parameters<InComponent["runInComponent"]>[1]) => Promise<T>;
  const row = (id: string) => inComponent<Row | null>((ctx) => ctx.db.get(id));
  const rows = (table: string) =>
    inComponent<Row[]>((ctx) => ctx.db.query(table).collect());
  // The pools' work and its retries, not each row's own schedule: sweeps,
  // expiry and purges stay pending.
  const { settle: drain } = clock(t);
  /** Stores bytes at `key` in the fake, as a browser's PUT would. */
  const upload = (key: string, body: string, contentType?: string) =>
    fake.put({}, key, body, {
      contentLength: body.length,
      ...(contentType === undefined ? {} : { contentType }),
    });
  const create = (
    input: Partial<Parameters<Objects["createUpload"]>[1]> = {},
  ) =>
    t.run(async (ctx) => {
      const { id, target } = await objects.createUpload(ctx, {
        store: "files",
        owner: "user_1",
        contentType: "image/png",
        size: 5,
        ...input,
      });
      const r = await objects.get(ctx, id);
      return { id, target, key: r?.key as string };
    });
  return {
    t,
    fake,
    objects,
    row,
    rows,
    drain,
    upload,
    create,
    inComponent,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  resetAdapters();
});

describe("completeUpload", () => {
  test("verifies the object and makes it ready with the adapter's size and etag", async () => {
    const { t, fake, objects, row, rows, drain, upload, create } = setup({
      files: { ...minio, quota: { perOwner: { bytes: 1000 } } },
    });
    const { id, key } = await create();
    await upload(key, "hello world", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await drain();

    expect(await row(id)).toMatchObject({
      status: "ready",
      size: 11,
      etag: fake.objects.get(key)?.etag,
      completedBy: "app",
    });
    const r = await row(id);
    expect(r?.readyAt).toEqual(expect.any(Number));
    expect(r?.uploadId).toBeUndefined();
    expect(script.uploaded).toEqual([
      {
        id,
        store: "files",
        key,
        owner: "user_1",
        size: 11,
        contentType: "image/png",
        replaced: false,
        completedBy: "app",
      },
    ]);
    // The reservation of the declared 5 bytes becomes the real 11.
    expect(await rows("usage")).toMatchObject([{ bytes: 11, count: 1 }]);
  });

  test("a real size past the quota fails, though the declared size fit", async () => {
    const { t, fake, objects, row, rows, drain, upload, create } = setup({
      files: { ...minio, quota: { perOwner: { bytes: 10 } } },
    });
    const { id, key } = await create({ size: 5 });
    await upload(key, "eleven byte", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await drain();
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(
      /11 bytes stored, 5 declared: .*quota of 10 bytes/,
    );
    expect(fake.objects.has(key)).toBe(false);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
  });

  test("oversize upload fails verification and is deleted", async () => {
    const { t, fake, objects, row, rows, drain, create } = setup({
      files: {
        ...minio,
        maxSize: "2 GB",
        multipartThreshold: "2 GB",
        quota: { perOwner: { bytes: "10 GB" } },
      },
    });
    const { id, key } = await create({ contentType: "video/mp4", size: 1e9 });
    expect(await rows("usage")).toMatchObject([{ bytes: 1e9, count: 1 }]);
    fake.objects.set(key, {
      body: new Uint8Array(0),
      size: 3e9,
      etag: '"big"',
      contentType: "video/mp4",
      lastModified: 1,
    });
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await drain();

    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/3000000000 bytes is over .*2000000000/);
    expect(fake.objects.has(key)).toBe(false);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
    expect(script.uploaded).toEqual([]);
  });

  test("wrong type fails", async () => {
    const { t, fake, objects, row, drain, upload, create } = setup({
      files: minio,
    });
    const { id, key } = await create({ contentType: "image/png" });
    await upload(key, "<script>", "text/html");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await drain();

    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/text\/html/);
    expect(r?.failure).toMatch(/image\/png/);
    expect(fake.objects.has(key)).toBe(false);
    expect(script.uploaded).toEqual([]);
  });

  test("missing bytes fails", async () => {
    const { t, objects, row, rows, drain, create } = setup({
      files: { ...minio, quota: { perOwner: { count: 5 } } },
    });
    const { id } = await create();
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await drain();

    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/no object/);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
  });

  test("image/png; charset=binary passes for declared image/png", async () => {
    const { t, objects, row, drain, upload, create } = setup({ files: minio });
    const { id, key } = await create({ contentType: "image/png" });
    await upload(key, "png!", "image/png; charset=binary");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await drain();
    expect(await row(id)).toMatchObject({ status: "ready", size: 4 });
  });

  test("a batch of 50 ids completes all 50", async () => {
    const { t, objects, row, drain, upload } = setup({
      parts: { ...minio, keyPrefix: "p/" },
    });
    const keys = Array.from({ length: 50 }, (_, i) => `p/${i}.json`);
    const { ids } = await t.run((ctx) =>
      objects.uploadLinks(ctx, {
        store: "parts",
        owner: "worker",
        items: keys.map((key) => ({ key, contentType: "application/json" })),
      }),
    );
    for (const key of keys) await upload(key, "{}", "application/json");
    await t.run((ctx) => objects.completeUpload(ctx, { ids }));
    await drain();

    for (const id of ids) {
      expect(await row(id)).toMatchObject({ status: "ready", size: 2 });
    }
    expect(script.uploaded).toHaveLength(50);
    expect(new Set(script.uploaded.map((e) => e.id))).toEqual(new Set(ids));
  });

  test("parts or a storage id go with one id only; more than 500 ids throw", async () => {
    const { t, objects } = setup({ files: minio });
    const ids = ["a", "b"] as ObjectId[];
    await expect(
      t.run((ctx) =>
        objects.completeUpload(ctx, {
          ids,
          parts: [{ partNumber: 1, etag: "x" }],
        } as never),
      ),
    ).rejects.toThrow(/one id/);
    const many = Array.from({ length: 501 }, (_, i) => `id${i}` as ObjectId);
    await expect(
      t.run((ctx) => objects.completeUpload(ctx, { ids: many })),
    ).rejects.toThrow(/at most 500/);
  });

  test("completing a non-pending id throws NOT_FOUND", async () => {
    const { t, objects, drain, upload, create } = setup({ files: minio });
    const { id, key } = await create();
    await upload(key, "hello", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await drain();
    await expect(
      t.run((ctx) => objects.completeUpload(ctx, { id })),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
    await expect(
      t.run((ctx) =>
        objects.completeUpload(ctx, { id: "not-an-id" as ObjectId }),
      ),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
  });

  test("completing a pending id twice verifies it once", async () => {
    const { t, objects, row, drain, upload, create } = setup({ files: minio });
    const { id, key } = await create();
    await upload(key, "hello", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await t.run((ctx) => objects.completeUpload(ctx, { ids: [id, id] }));
    await drain();
    expect(await row(id)).toMatchObject({ status: "ready" });
    expect(script.uploaded).toHaveLength(1);
  });

  test("a provider error during verify retries through the pool and then fails with the scrubbed reason", async () => {
    const { t, fake, objects, row, rows, drain, upload, create } = setup({
      files: { ...minio, quota: { perOwner: { bytes: 100 } } },
    });
    const { id, key } = await create();
    await upload(key, "hello", "image/png");
    fake.fail(
      "head",
      100,
      new ObjectsError(
        "PROVIDER",
        `SlowDown: please reduce your request rate (${TEST_CREDENTIALS.secretAccessKey})`,
        undefined,
        { providerCode: "SlowDown", status: 503 },
      ),
    );
    const head = vi.spyOn(fake, "head");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await drain();

    expect(head).toHaveBeenCalledTimes(5);
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/SlowDown/);
    expect(r?.failure).not.toContain(TEST_CREDENTIALS.secretAccessKey);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
    expect(script.uploaded).toEqual([]);
  });

  test("verification uses the config the row was created under, not the newest", async () => {
    const { t, objects, row, rows, drain, upload, create } = setup({
      files: { ...minio, quota: { perOwner: { bytes: 100 } } },
    });
    const ready = await create();
    const missing = await create();
    await upload(ready.key, "hello", "image/png");
    await t.run((ctx) =>
      objects.completeUpload(ctx, { ids: [ready.id, missing.id] }),
    );
    // A second instance, with other stores and no hook, records a newer
    // config before the jobs run.
    const other = new Objects(objects.component, {
      credentials,
      stores: { other: minio },
    });
    await t.run((ctx) =>
      other.createUpload(ctx, {
        store: "other",
        owner: "o",
        contentType: "text/plain",
        size: 1,
      }),
    );
    await drain();
    expect(await row(ready.id)).toMatchObject({ status: "ready", size: 5 });
    const r = await row(missing.id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/no object/);
    // A's hook ran, and A's reservation for the failed upload was released.
    expect(script.uploaded).toMatchObject([{ id: ready.id }]);
    expect(await rows("usage")).toMatchObject([{ bytes: 5, count: 1 }]);
  });

  test("a row whose config is gone fails, keeping its upload id, and says nothing was cleaned up", async () => {
    const { t, fake, objects, row, drain, inComponent } = setup({
      files: { ...minio, multipartThreshold: "32 MiB" },
    });
    const { id } = await t.action((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "video/mp4",
        size: 40 * MiB,
      }),
    );
    await t.run((ctx) =>
      objects.completeUpload(ctx, {
        id,
        parts: [{ partNumber: 1, etag: '"x"' }],
      }),
    );
    await inComponent(async (ctx) => {
      for (const c of await ctx.db.query("config").collect()) {
        await ctx.db.delete(c._id);
      }
    });
    await drain();
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed", uploadId: "upload-1" });
    expect(r?.failure).toMatch(/bytes were not cleaned up/);
    expect(fake.uploads.has("upload-1")).toBe(true);
  });

  test("the verify job's id is recorded on its row", async () => {
    const { t, objects, row, upload, create } = setup({ files: minio });
    const { id, key } = await create();
    await upload(key, "hello", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    expect((await row(id))?.verifyWorkId).toEqual(expect.any(String));
  });

  test("a canceled verify job fails its row and releases its quota", async () => {
    const { t, objects, row, rows, drain, upload, create, inComponent } = setup(
      { files: { ...minio, quota: { perOwner: { count: 5 } } } },
    );
    const { id, key } = await create();
    await upload(key, "hello", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    const workId = (await row(id))?.verifyWorkId as string;
    await inComponent((ctx) =>
      new Workpool(components.verify, {}).cancel(
        ctx as unknown as Parameters<Workpool["cancel"]>[0],
        workId as WorkId,
      ),
    );
    await drain();
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/canceled/);
    expect(await rows("usage")).toMatchObject([{ count: 0 }]);
    expect(script.uploaded).toEqual([]);
  });

  test("accept schedules expiry from expiresAt, or from the store's expireAfter", async () => {
    const { t, objects, row, drain, upload, create, inComponent } = setup({
      files: minio,
      scratch: { ...minio, keyPrefix: "tmp/", expireAfter: "7d" },
    });
    const at = NOW + 3 * 24 * 3600 * 1000;
    const own = await create({ expiresAt: at });
    const dflt = await create({ store: "scratch" });
    await upload(own.key, "a", "image/png");
    await upload(dflt.key, "b", "image/png");
    await t.run((ctx) =>
      objects.completeUpload(ctx, { ids: [own.id, dflt.id] }),
    );
    await drain();
    expect(await row(own.id)).toMatchObject({ status: "ready", expiresAt: at });
    const d = await row(dflt.id);
    expect(d).toMatchObject({ status: "ready" });
    expect(d?.expiresAt).toBe((d?.readyAt as number) + 7 * 24 * 3600 * 1000);
    const scheduled = await inComponent<Row[]>((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    const due = (id: string) =>
      scheduled
        .filter(
          (f) =>
            f.name === "housekeeping:due" &&
            (f.args as { id: string }[])[0]?.id === id,
        )
        .map((f) => f.scheduledTime);
    expect(due(own.id)).toContain(at);
    expect(due(dflt.id)).toContain(d?.expiresAt);
  });

  test("the quota re-check on the real size checks bytes, not the count", async () => {
    const { t, objects, row, drain, upload, create } = setup({
      files: { ...minio, quota: { perOwner: { count: 1, bytes: 100 } } },
    });
    const tight = await create({ size: 2 });
    // Another instance with a looser count shares the store's counters.
    const loose = new Objects(objects.component, {
      credentials,
      stores: { files: { ...minio, quota: { perOwner: { count: 5 } } } },
    });
    await t.run((ctx) =>
      loose.createUpload(ctx, {
        store: "files",
        owner: "user_1",
        contentType: "image/png",
        size: 1,
      }),
    );
    await upload(tight.key, "hello", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id: tight.id }));
    await drain();
    expect(await row(tight.id)).toMatchObject({ status: "ready", size: 5 });
  });

  test("a Convex upload completes with its storage id, which becomes the key", async () => {
    const { t, objects, row, drain, inComponent } = setup({
      media: { provider: "convex" },
    });
    const { id } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "media",
        owner: "o",
        contentType: "image/png",
        size: 4,
      }),
    );
    const storageId = await inComponent<string>((ctx) =>
      ctx.storage.store(new Blob(["png!"], { type: "image/png" })),
    );
    await t.run((ctx) => objects.completeUpload(ctx, { id, storageId }));
    await drain();
    expect(await row(id)).toMatchObject({
      status: "ready",
      key: storageId,
      size: 4,
    });
    expect(script.uploaded).toMatchObject([{ id, key: storageId, size: 4 }]);
  });
});

describe("Convex storage ids", () => {
  const convexStores = {
    media: { provider: "convex" as const },
    docs: { provider: "convex" as const },
  };
  const createIn = (
    t: ReturnType<typeof setup>["t"],
    objects: Objects,
    store: string,
  ) =>
    t.run((ctx) =>
      objects.createUpload(ctx, {
        store,
        owner: "o",
        contentType: "image/png",
        size: 4,
      }),
    );

  test("a storage id a live row in any Convex store holds is KEY_TAKEN", async () => {
    const { t, objects, drain, inComponent } = setup(convexStores);
    const first = await createIn(t, objects, "media");
    const second = await createIn(t, objects, "docs");
    const storageId = await inComponent<string>((ctx) =>
      ctx.storage.store(new Blob(["png!"], { type: "image/png" })),
    );
    await t.run((ctx) =>
      objects.completeUpload(ctx, { id: first.id, storageId }),
    );
    await drain();
    await expect(
      t.run((ctx) => objects.completeUpload(ctx, { id: second.id, storageId })),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
  });

  test("a file stored before the upload was created is refused", async () => {
    const { t, objects, inComponent } = setup(convexStores);
    const storageId = await inComponent<string>((ctx) =>
      ctx.storage.store(new Blob(["png!"], { type: "image/png" })),
    );
    vi.setSystemTime(NOW + 60_000);
    const { id } = await createIn(t, objects, "media");
    await expect(
      t.run((ctx) => objects.completeUpload(ctx, { id, storageId })),
    ).rejects.toMatchObject({ data: { code: "KEY_INVALID" } });
  });
});

describe("multipart", () => {
  const big = {
    files: { ...minio, multipartThreshold: "32 MiB", partSize: "16 MiB" },
  };

  test("startMultipart for 40 MiB at 16 MiB parts returns 3 part URLs and stores the upload id", async () => {
    const { t, objects, row } = setup(big);
    const { id, target } = await t.action((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "video/mp4",
        size: 40 * MiB,
      }),
    );
    if (target.kind !== "multipart") throw new Error("expected multipart");
    expect(target.partSize).toBe(16 * MiB);
    expect(target.parts.map((p) => p.partNumber)).toEqual([1, 2, 3]);
    for (const p of target.parts) {
      expect(p.url).toContain("uploadId=upload-1");
      expect(p.url).toContain(`partNumber=${p.partNumber}`);
    }
    // Part URLs live for the store's uploadTtl (default 15 min), not linkTtl.
    for (const p of target.parts) expect(p.url).toContain("ttl=900");
    expect(target.expiresAt).toBe(NOW + 900 * 1000);
    expect(await row(id)).toMatchObject({
      status: "pending",
      uploadId: "upload-1",
      declaredSize: 40 * MiB,
    });
  });

  test("completeUpload with 3 etags calls completeMultipart before head", async () => {
    const { t, fake, objects, row, drain } = setup(big);
    const { id, target } = await t.action((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "video/mp4",
        size: 40 * MiB,
      }),
    );
    if (target.kind !== "multipart") throw new Error("expected multipart");
    const key = (await row(id))?.key as string;
    const parts: { partNumber: number; etag: string }[] = [];
    for (const { partNumber } of target.parts) {
      const body = `part ${partNumber}`;
      const etag = await fake.uploadPart(
        {},
        key,
        "upload-1",
        partNumber,
        new Response(body).body as ReadableStream,
        body.length,
      );
      parts.push({ partNumber, etag });
    }
    const complete = vi.spyOn(fake, "completeMultipart");
    const head = vi.spyOn(fake, "head");
    await t.run((ctx) => objects.completeUpload(ctx, { id, parts }));
    await drain();

    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]?.slice(1)).toEqual([key, "upload-1", parts]);
    expect(head).toHaveBeenCalled();
    expect(complete.mock.invocationCallOrder[0]).toBeLessThan(
      head.mock.invocationCallOrder[0] as number,
    );
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready", size: 18 });
    expect(r?.uploadId).toBeUndefined();
  });

  test("a start the provider refuses fails the row and releases its quota", async () => {
    const { t, fake, objects, rows } = setup({
      files: { ...big.files, quota: { perOwner: { count: 5 } } },
    });
    fake.fail(
      "createMultipart",
      1,
      new ObjectsError(
        "PROVIDER",
        `AccessDenied (HTTP 403): ${TEST_CREDENTIALS.secretAccessKey}`,
        undefined,
        { providerCode: "AccessDenied", status: 403 },
      ),
    );
    const err = await t
      .action((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "video/mp4",
          size: 40 * MiB,
        }),
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ data: { code: "PROVIDER" } });
    expect(JSON.stringify(err)).not.toContain(TEST_CREDENTIALS.secretAccessKey);
    const [r] = await rows("objects");
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/could not be started: AccessDenied/);
    expect(r?.failure).not.toContain(TEST_CREDENTIALS.secretAccessKey);
    expect(await rows("usage")).toMatchObject([{ count: 0 }]);
  });

  test("parts the provider refuses abort the upload and fail the row", async () => {
    const { t, fake, objects, row, rows, drain } = setup({
      files: { ...big.files, quota: { perOwner: { count: 5 } } },
    });
    const { id } = await t.action((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "video/mp4",
        size: 40 * MiB,
      }),
    );
    expect(fake.uploads.has("upload-1")).toBe(true);
    fake.fail(
      "completeMultipart",
      1,
      new ObjectsError(
        "PROVIDER",
        "InvalidPart (HTTP 400): One or more of the specified parts could not be found",
        undefined,
        { providerCode: "InvalidPart", status: 400 },
      ),
    );
    await t.run((ctx) =>
      objects.completeUpload(ctx, {
        id,
        parts: [{ partNumber: 1, etag: '"nope"' }],
      }),
    );
    await drain();
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/InvalidPart/);
    expect(r?.uploadId).toBeUndefined();
    expect(fake.uploads.has("upload-1")).toBe(false);
    expect(await rows("usage")).toMatchObject([{ count: 0 }]);
  });

  test("a part size above the provider's maxPart is clamped to it", async () => {
    const { t, objects } = setup({
      files: { ...minio, multipartThreshold: "1 MiB", partSize: "8 GiB" },
    });
    const { target } = await t.action((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "video/mp4",
        size: 40 * MiB,
      }),
    );
    if (target.kind !== "multipart") throw new Error("expected multipart");
    expect(target.partSize).toBe(5 * 1024 * MiB);
    expect(target.parts).toHaveLength(1);
  });

  test("a part signing failure aborts the upload and fails the row, scrubbed", async () => {
    const { t, fake, objects, rows } = setup({
      files: { ...big.files, quota: { perOwner: { count: 5 } } },
    });
    fake.fail(
      "presignPart",
      1,
      new ObjectsError(
        "PROVIDER",
        `signing broke near ${TEST_CREDENTIALS.secretAccessKey}`,
      ),
    );
    const err = await t
      .action((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "video/mp4",
          size: 40 * MiB,
        }),
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ data: { code: "PROVIDER" } });
    expect(JSON.stringify(err)).not.toContain(TEST_CREDENTIALS.secretAccessKey);
    const [r] = await rows("objects");
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/could not be signed/);
    expect(r?.failure).not.toContain(TEST_CREDENTIALS.secretAccessKey);
    expect(r?.uploadId).toBeUndefined();
    expect(fake.uploads.size).toBe(0);
    expect(await rows("usage")).toMatchObject([{ count: 0 }]);
  });

  test("part size grows so the parts fit maxParts", async () => {
    const { t, fake, objects } = setup({
      files: { ...minio, multipartThreshold: "1 MiB", partSize: "5 MiB" },
    });
    fake.capabilities.multipart = {
      minPart: 5 * MiB,
      maxPart: 5 * 1024 * MiB,
      maxParts: 4,
      equalParts: true,
    };
    const { target } = await t.action((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "video/mp4",
        size: 30 * MiB,
      }),
    );
    if (target.kind !== "multipart") throw new Error("expected multipart");
    expect(target.partSize).toBe(7.5 * MiB);
    expect(target.parts).toHaveLength(4);
  });
});

describe("multipart uploads the provider no longer knows", () => {
  const big = {
    files: { ...minio, multipartThreshold: "32 MiB", partSize: "16 MiB" },
  };
  const start = async (h: ReturnType<typeof setup>) => {
    const { id } = await h.t.action((ctx) =>
      h.objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "video/mp4",
        size: 40 * MiB,
      }),
    );
    return { id, key: (await h.row(id))?.key as string };
  };
  const slowDown = () =>
    new ObjectsError("PROVIDER", "SlowDown", undefined, { status: 503 });
  /** An abort that reaches the provider but whose reply is lost: retried, it meets NoSuchUpload. */
  const abortThenLose = (fake: ReturnType<typeof createFakeAdapter>) => {
    const abort = fake.abortMultipart.bind(fake);
    let lost = false;
    vi.spyOn(fake, "abortMultipart").mockImplementation(async (...a) => {
      await abort(...a);
      if (!lost) {
        lost = true;
        throw slowDown();
      }
    });
  };

  test("completed without its parts: the reason holds when the abort is retried", async () => {
    const h = setup(big);
    const { id } = await start(h);
    abortThenLose(h.fake);
    await h.t.run((ctx) => h.objects.completeUpload(ctx, { id, parts: [] }));
    await h.drain();
    const r = await h.row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/completed without its parts/);
    expect(r?.uploadId).toBeUndefined();
    expect(h.fake.uploads.size).toBe(0);
  });

  test("a part list refused for good: the reason holds when the run is retried after the abort", async () => {
    const h = setup(big);
    const { id } = await start(h);
    h.fake.fail(
      "completeMultipart",
      1,
      new ObjectsError("PROVIDER", "InvalidPart", undefined, {
        providerCode: "InvalidPart",
        status: 400,
      }),
    );
    abortThenLose(h.fake);
    await h.t.run((ctx) =>
      h.objects.completeUpload(ctx, {
        id,
        parts: [{ partNumber: 1, etag: '"x"' }],
      }),
    );
    await h.drain();
    const r = await h.row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/could not be joined: InvalidPart/);
    expect(r?.uploadId).toBeUndefined();
    expect(h.fake.uploads.size).toBe(0);
  });

  test("gone at the join, with bytes at the key that show no join: refused, not accepted", async () => {
    const h = setup(big);
    const { id, key } = await start(h);
    // Aborted elsewhere (or expired); something else wrote the key.
    h.fake.uploads.delete("upload-1");
    await h.upload(key, "not a join", "video/mp4");
    await h.t.run((ctx) =>
      h.objects.completeUpload(ctx, {
        id,
        parts: [{ partNumber: 1, etag: '"x"' }],
      }),
    );
    await h.drain();
    const r = await h.row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/multipart upload is gone/);
    expect(script.uploaded).toHaveLength(0);
  });

  test("a part signing failure whose abort finds the upload gone leaves nothing open", async () => {
    const h = setup(big);
    h.fake.fail("presignPart", 1, slowDown());
    vi.spyOn(h.fake, "abortMultipart").mockImplementationOnce(
      async (_ctx, _key, uploadId) => {
        h.fake.uploads.delete(uploadId);
        throw new ObjectsError("PROVIDER", "NoSuchUpload", undefined, {
          providerCode: "NoSuchUpload",
          status: 404,
        });
      },
    );
    await expect(
      h.t.action((ctx) =>
        h.objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "video/mp4",
          size: 40 * MiB,
        }),
      ),
    ).rejects.toThrow(/SlowDown/);
    const [r] = await h.rows("objects");
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.uploadId).toBeUndefined();
  });
});

describe("joinEvidence", () => {
  const meta = (etag: string, lastModified: number) => ({
    size: 1,
    etag,
    lastModified,
  });
  const started = Date.UTC(2026, 11, 9, 12, 0, 0, 400);

  test("a multipart-style etag shows a join", () => {
    expect(joinEvidence(meta('"abc-3"', 0), started)).toBe(true);
    expect(joinEvidence(meta("abc-12", 0), undefined)).toBe(true);
  });

  test("a write at or after the start shows a join, to the second (HTTP dates)", () => {
    expect(
      joinEvidence(meta('"abc"', Date.UTC(2026, 11, 9, 12)), started),
    ).toBe(true);
    expect(
      joinEvidence(meta('"abc"', Date.UTC(2026, 11, 9, 11, 59, 59)), started),
    ).toBe(false);
    expect(
      joinEvidence(meta('"abc"', Date.UTC(2026, 11, 9, 13)), undefined),
    ).toBe(false);
  });

  test("nothing there, or the previous version, shows none", () => {
    expect(joinEvidence(null, started)).toBe(false);
    expect(joinEvidence(meta('"abc-2"', started), started, '"abc-2"')).toBe(
      false,
    );
  });
});

describe("plainPut verification without a declared type", () => {
  const plain = { plainPut: true } as const;
  const make = (c: ReturnType<typeof setup>, input: object = {}) =>
    c.t.run(async (ctx) => {
      const { id } = await c.objects.createUpload(ctx, {
        store: "files",
        owner: "user_1",
        size: 5,
        ...plain,
        ...input,
      } as never);
      const r = await c.objects.get(ctx, id);
      return { id, key: r?.key as string };
    });

  test("any stored type is accepted and recorded, and onUploaded carries it", async () => {
    const c = setup({ files: minio });
    const { id, key } = await make(c);
    await c.upload(key, "hello", "Text/Plain; charset=utf-8");
    await c.t.run((ctx) => c.objects.completeUpload(ctx, { id }));
    await c.drain();
    expect(await c.row(id)).toMatchObject({
      status: "ready",
      size: 5,
      contentType: "Text/Plain; charset=utf-8",
    });
    expect(script.uploaded).toMatchObject([
      { id, contentType: "Text/Plain; charset=utf-8", replaced: false },
    ]);
  });

  test("an object stored with no type is ready with no type and an empty event type", async () => {
    const c = setup({ files: minio });
    const { id, key } = await make(c);
    await c.upload(key, "hello");
    await c.t.run((ctx) => c.objects.completeUpload(ctx, { id }));
    await c.drain();
    const r = await c.row(id);
    expect(r).toMatchObject({ status: "ready", size: 5 });
    expect(r?.contentType).toBeUndefined();
    expect(r?.etag).toEqual(expect.any(String));
    expect(script.uploaded).toMatchObject([{ id, contentType: "" }]);
  });

  test("a stored type over 255 characters is not recorded", async () => {
    const c = setup({ files: minio });
    const { id, key } = await make(c);
    await c.upload(key, "hello", `text/plain; x=${"a".repeat(250)}`);
    await c.t.run((ctx) => c.objects.completeUpload(ctx, { id }));
    await c.drain();
    const r = await c.row(id);
    expect(r).toMatchObject({ status: "ready", size: 5 });
    expect(r?.contentType).toBeUndefined();
    expect(script.uploaded).toMatchObject([{ id, contentType: "" }]);
  });

  test.each([
    ["an empty", ""],
    ["a malformed", "foo"],
  ])(
    "%s stored type is not recorded, and a move of the object is not refused for it",
    async (_name, stored) => {
      const c = setup({
        files: minio,
        backup: { ...minio, bucket: "bkt2", keyPrefix: "b/" },
      });
      const { id, key } = await make(c);
      await c.upload(key, "hello", stored);
      await c.t.run((ctx) => c.objects.completeUpload(ctx, { id }));
      await c.drain();
      const r = await c.row(id);
      expect(r).toMatchObject({ status: "ready", size: 5 });
      expect(r?.contentType).toBeUndefined();
      expect(script.uploaded).toMatchObject([{ id, contentType: "" }]);
      const job = await c.t.run((ctx) =>
        c.objects.move(ctx, { from: id, to: { store: "backup" } }),
      );
      let status = await c.t.run((ctx) => c.objects.job(ctx, job));
      for (let i = 0; i < 20 && status?.status === "running"; i++) {
        await c.drain();
        status = await c.t.run((ctx) => c.objects.job(ctx, job));
      }
      expect(status).toMatchObject({ status: "done" });
      const items = await c.rows("jobItems");
      expect(items.length).toBeGreaterThan(0);
      expect(items.filter((i) => i.status === "failed")).toEqual([]);
      const moved = (await c.rows("objects")).filter(
        (o) => o.store === "backup" && o.status === "ready",
      );
      expect(moved).toHaveLength(1);
      expect(moved[0]?.contentType).toBeUndefined();
    },
  );

  test("a valid stored type on a type-less plain upload is recorded", async () => {
    const c = setup({ files: minio });
    const { id, key } = await make(c);
    await c.upload(key, "hello", "image/png");
    await c.t.run((ctx) => c.objects.completeUpload(ctx, { id }));
    await c.drain();
    expect(await c.row(id)).toMatchObject({
      status: "ready",
      contentType: "image/png",
    });
    expect(script.uploaded).toMatchObject([{ id, contentType: "image/png" }]);
  });

  test("a declared type is still compared and not overwritten", async () => {
    const c = setup({ files: minio });
    const { id, key } = await make(c, { contentType: "image/png" });
    await c.upload(key, "hello", "image/png; x=1");
    await c.t.run((ctx) => c.objects.completeUpload(ctx, { id }));
    await c.drain();
    expect(await c.row(id)).toMatchObject({
      status: "ready",
      contentType: "image/png",
    });
    const bad = await make(c, { contentType: "image/png" });
    await c.upload(bad.key, "hello", "text/html");
    await c.t.run((ctx) => c.objects.completeUpload(ctx, { id: bad.id }));
    await c.drain();
    expect(await c.row(bad.id)).toMatchObject({ status: "failed" });
  });
});

describe("a store behind a compressing proxy", () => {
  const BODY = '{"hello":"world"}';
  const ETAG = '"5eb63bbbe01eeed093cb22bb8f5acdc3"';

  /**
   * The built-in S3 adapter, over a `fetch` that answers a HEAD the way a
   * proxy compressing JSON on the fly does when the request allows gzip (as
   * a runtime's `fetch` does by default): no `content-length`, a weak ETag.
   * With `honoursIdentity: false` it compresses whatever was asked.
   */
  function proxied(honoursIdentity: boolean) {
    resetAdapters();
    const heads: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const h = (init.headers ?? {}) as Record<string, string>;
      if (init.method !== "HEAD") return new Response(null, { status: 500 });
      const coding = h["accept-encoding"] ?? "gzip, deflate, br";
      heads.push(coding);
      const base = {
        "content-type": "application/json",
        "last-modified": new Date(NOW).toUTCString(),
      };
      return coding === "identity" && honoursIdentity
        ? new Response(null, {
            headers: {
              ...base,
              "content-length": String(BODY.length),
              etag: ETAG,
            },
          })
        : new Response(null, {
            headers: {
              ...base,
              "content-encoding": "gzip",
              etag: `W/${ETAG}`,
            },
          });
    });
    return heads;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("an upload is verified at its stored size and strong ETag", async () => {
    const { t, objects, row, drain, create } = setup({ files: minio });
    const heads = proxied(true);
    const { id } = await create({
      contentType: "application/json",
      size: BODY.length,
    });
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await drain();
    expect(heads).toEqual(["identity"]);
    expect(await row(id)).toMatchObject({
      status: "ready",
      size: BODY.length,
      etag: ETAG,
    });
  });

  test("a reply still compressed is never registered: verification retries, then fails", async () => {
    const { t, objects, row, rows, drain, create } = setup({
      files: { ...minio, quota: { perOwner: { bytes: 1000 } } },
    });
    const heads = proxied(false);
    const { id } = await create({
      contentType: "application/json",
      size: BODY.length,
    });
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await drain();
    // Five attempts, each asking for identity and then for gzip.
    expect(heads).toEqual(Array(5).fill(["identity", "gzip"]).flat());
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    // Nothing the weak reply said was registered, nothing was announced,
    // and the reservation was released.
    expect(r?.etag).toBeUndefined();
    expect(r?.readyAt).toBeUndefined();
    expect(script.uploaded).toEqual([]);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
    expect(r?.failure).toMatch(
      /can't measure the object: no content-length and a weak ETag/,
    );
  });
});

describe("stillHolds", () => {
  const unmeasuredReply = () =>
    new ObjectsError(
      "PROVIDER",
      "HEAD can't measure the object: no content-length",
      undefined,
      { providerCode: "UnmeasuredReply" },
    );

  async function held() {
    const fake = createFakeAdapter();
    const { etag } = await fake.put({}, "k", "old", { contentLength: 3 });
    return { fake, etag };
  }

  test("a HEAD that can't be measured is asked once more", async () => {
    const { fake, etag } = await held();
    fake.fail("head", 1, unmeasuredReply());
    const head = vi.spyOn(fake, "head");
    expect(await stillHolds(fake, {}, "k", etag)).toBe(true);
    expect(head).toHaveBeenCalledTimes(2);
  });

  test("a HEAD that can't be measured twice keeps the previous version: something answered at the key", async () => {
    const { fake } = await held();
    fake.fail("head", 2, unmeasuredReply());
    expect(await stillHolds(fake, {}, "k", '"anything"')).toBe(true);
  });

  test("after a write known to have landed, a HEAD that can't be measured twice is not the previous version", async () => {
    const { fake, etag } = await held();
    fake.fail("head", 2, unmeasuredReply());
    expect(await stillHolds(fake, {}, "k", etag, { landed: true })).toBe(false);
  });

  test("after a write known to have landed, a measured HEAD still decides: identical bytes are the previous version", async () => {
    const { fake, etag } = await held();
    expect(await stillHolds(fake, {}, "k", etag, { landed: true })).toBe(true);
  });

  test("a weak previous etag is the same version as the strong etag a HEAD now reads", async () => {
    const { fake, etag } = await held();
    expect(await stillHolds(fake, {}, "k", `W/${etag}`)).toBe(true);
    expect(await stillHolds(fake, {}, "k", 'W/"other"')).toBe(false);
  });

  test("any other failure, or another etag, is not the previous version", async () => {
    const { fake, etag } = await held();
    fake.fail(
      "head",
      1,
      new ObjectsError("PROVIDER", "AccessDenied (HTTP 403)", undefined, {
        providerCode: "AccessDenied",
        status: 403,
      }),
    );
    expect(await stillHolds(fake, {}, "k", etag)).toBe(false);
    expect(await stillHolds(fake, {}, "k", '"other"')).toBe(false);
    expect(await stillHolds(fake, {}, "k", etag)).toBe(true);
  });
});
