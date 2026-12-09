/// <reference types="vite/client" />
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import {
  resetScript,
  script,
  TEST_CREDENTIALS,
} from "../../test/app/script.js";
import { Objects, type ObjectsOptions } from "../client/index.js";
import { createFakeAdapter } from "../providers/fake.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import { type ObjectId, ObjectsError } from "../shared/types.js";
import { register } from "../test.js";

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
  query(table: string): { collect(): Promise<Row[]> };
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
  const drain = () => t.finishAllScheduledFunctions(vi.runAllTimers);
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

  test("a store missing from the current config fails the item without crashing", async () => {
    const { t, objects, row, drain, upload, create } = setup({ files: minio });
    const { id, key } = await create();
    await upload(key, "hello", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    // A second instance (other stores) records a newer config before the job runs.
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
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/store "files" is not in the current config/);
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
    expect(target.expiresAt).toBe(NOW + 3600 * 1000);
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
