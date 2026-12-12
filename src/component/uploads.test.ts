/// <reference types="vite/client" />
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import { resetScript, script } from "../../test/app/script.js";
import { setup as fakeSetup } from "../../test/harness.js";
import { Objects, type ObjectsOptions } from "../client/index.js";
import { createFakeAdapter } from "../providers/fake.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import { type ObjectId, ObjectsError } from "../shared/types.js";
import { register } from "../test.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");

const credentials = makeFunctionReference<"query">(
  "credentials:get",
) as unknown as ObjectsOptions["credentials"];

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const MiB = 1024 * 1024;

type Row = Record<string, unknown> & { _id: string; status: string };
type Db = {
  get(id: string): Promise<Row | null>;
  patch(id: string, fields: Record<string, unknown>): Promise<void>;
  query(table: string): { collect(): Promise<Row[]> };
  system: { query(table: string): { collect(): Promise<Row[]> } };
};
type InComponent = {
  runInComponent<T>(
    path: string,
    fn: (ctx: { db: Db }) => Promise<T>,
  ): Promise<T>;
};

function setup(stores: ObjectsOptions["stores"]) {
  const t = convexTest(appSchema, appModules);
  const component = register(t, "objects");
  const objects = new Objects(component, { credentials, stores });
  const inComponent = <T>(fn: (ctx: { db: Db }) => Promise<T>) =>
    (t as unknown as InComponent).runInComponent("objects", fn);
  const row = (id: string) => inComponent((ctx) => ctx.db.get(id));
  const rows = (table: string) =>
    inComponent((ctx) => ctx.db.query(table).collect());
  return { t, component, objects, row, rows, inComponent };
}

const minio = {
  provider: "minio" as const,
  endpoint: "http://127.0.0.1:9000",
  bucket: "bkt",
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  resetAdapters();
});

describe("createUpload", () => {
  test("a single-PUT upload returns a put target for keyPrefix + id and a pending row", async () => {
    const { t, objects, row, inComponent } = setup({
      files: { ...minio, keyPrefix: "u/", cacheControl: "private" },
    });
    const { id, target } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "user_1",
        contentType: "image/png",
        size: 1234,
      }),
    );
    expect(target.kind).toBe("put");
    if (target.kind !== "put") throw new Error("unreachable");
    const url = new URL(target.url);
    expect(url.pathname).toBe(`/bkt/u/${id}`);
    // Upload links live for uploadTtl (default 15 min), not linkTtl (1 h).
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    // The declared size is signed, and a component key is fresh, so the
    // PUT is conditional too (MinIO enforces both).
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "cache-control;content-length;content-type;host;if-none-match",
    );
    expect(target.headers).toEqual({
      "content-type": "image/png",
      "cache-control": "private",
      "content-length": "1234",
      "if-none-match": "*",
    });
    expect(target.expiresAt).toBe(NOW + 900 * 1000);

    const r = await row(id);
    expect(r).toMatchObject({
      store: "files",
      key: `u/${id}`,
      owner: "user_1",
      status: "pending",
      declaredSize: 1234,
      contentType: "image/png",
      cacheControl: "private",
      origin: "upload",
      createdAt: NOW,
      pendingExpiresAt: NOW + 24 * 3600 * 1000,
    });
    expect(r?.size).toBeUndefined();

    const scheduled = await inComponent((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]).toMatchObject({
      name: "housekeeping:due",
      args: [{ id }],
      scheduledTime: NOW + 24 * 3600 * 1000,
    });
    expect(script.calls).toEqual([
      { store: "files", tenant: null, purpose: "upload" },
    ]);
    // Each row's sweep stays scheduled a day ahead; nothing else is running.
    await t.finishInProgressScheduledFunctions();
  });

  test("an app key outside the store's prefix throws KEY_INVALID", async () => {
    const { t, objects } = setup({ files: { ...minio, keyPrefix: "u/" } });
    const create = (key: string) =>
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "text/plain",
          size: 1,
          key,
        }),
      );
    await expect(create("other/a.txt")).rejects.toMatchObject({
      data: { code: "KEY_INVALID" },
    });
    await expect(create("u/../a.txt")).rejects.toMatchObject({
      data: { code: "KEY_INVALID" },
    });
    await expect(create("u/user 1/a+b=c é.txt")).resolves.toMatchObject({
      target: { kind: "put" },
    });
  });

  test("concurrent createUpload on one app key: one wins", async () => {
    const { t, objects, rows } = setup({ files: minio });
    const create = () =>
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "text/plain",
          size: 1,
          key: "venue=x/2026/12/09/part.json",
        }),
      );
    const results = await Promise.allSettled([create(), create()]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    expect(await rows("objects")).toHaveLength(1);
  });

  test("a tombstoned key can be reused on a normal store, not on an immutable one", async () => {
    const { t, objects, inComponent } = setup({
      files: minio,
      assets: { ...minio, immutable: true },
    });
    const create = (store: string) =>
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store,
          owner: "o",
          contentType: "text/plain",
          size: 1,
          key: "voices/a.mp3",
        }),
      );
    for (const store of ["files", "assets"]) {
      const { id } = await create(store);
      await expect(create(store)).rejects.toMatchObject({
        data: { code: "KEY_TAKEN" },
      });
      await inComponent((ctx) =>
        ctx.db.patch(id, { status: "deleted", deletedAt: NOW }),
      );
    }
    await expect(create("files")).resolves.toMatchObject({
      target: { kind: "put" },
    });
    await expect(create("assets")).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
  });

  test("uploadTtl sets the link lifetime, whatever linkTtl is", async () => {
    const { t, objects } = setup({
      files: { ...minio, linkTtl: "2h", uploadTtl: "5m" },
    });
    const { target } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "text/plain",
        size: 1,
      }),
    );
    if (target.kind !== "put") throw new Error("expected a put target");
    expect(new URL(target.url).searchParams.get("X-Amz-Expires")).toBe("300");
    expect(target.expiresAt).toBe(NOW + 300 * 1000);
  });

  test("an app key is signed If-None-Match only while it has never had a row", async () => {
    const { t, objects, inComponent } = setup({ files: minio });
    const create = () =>
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "text/plain",
          size: 1,
          key: "voices/a.mp3",
        }),
      );
    const signed = (target: { kind: string; url?: string }) =>
      new URL(target.url as string).searchParams.get("X-Amz-SignedHeaders");
    const fresh = await create();
    if (fresh.target.kind !== "put") throw new Error("expected a put target");
    expect(fresh.target.headers["if-none-match"]).toBe("*");
    expect(signed(fresh.target)).toContain("if-none-match");
    // A tombstone may still have bytes behind it (a provider delete
    // pending), so a reused key gets no condition; the size is still signed.
    await inComponent((ctx) =>
      ctx.db.patch(fresh.id, { status: "deleted", deletedAt: NOW }),
    );
    const reused = await create();
    if (reused.target.kind !== "put") throw new Error("expected a put target");
    expect(reused.target.headers["if-none-match"]).toBeUndefined();
    expect(signed(reused.target)).toBe("content-length;content-type;host");
  });

  test("a store without the capabilities signs neither size nor condition", async () => {
    const { t, objects } = setup({
      files: { ...minio, provider: "maxio" },
    });
    const { target } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "text/plain",
        size: 1,
      }),
    );
    if (target.kind !== "put") throw new Error("expected a put target");
    expect(new URL(target.url).searchParams.get("X-Amz-SignedHeaders")).toBe(
      "host",
    );
    expect(target.headers).toEqual({ "content-type": "text/plain" });
  });

  test("size above maxSize throws TOO_LARGE", async () => {
    const { t, objects } = setup({ files: { ...minio, maxSize: "2 GB" } });
    await expect(
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "video/mp4",
          size: 3e9,
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "TOO_LARGE" } });
  });

  test("accept refuses a type outside it", async () => {
    const { t, objects } = setup({ media: { ...minio, accept: ["image/*"] } });
    const create = (contentType: string) =>
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "media",
          owner: "o",
          contentType,
          size: 10,
        }),
      );
    await expect(create("application/pdf")).rejects.toMatchObject({
      data: { code: "TYPE_REFUSED" },
    });
    await expect(create("Image/PNG; charset=binary")).resolves.toMatchObject({
      target: { kind: "put" },
    });
  });

  test("a Convex store returns a convex target and refuses an app key", async () => {
    const { t, objects, row } = setup({ media: { provider: "convex" } });
    const { id, target } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "media",
        owner: "o",
        contentType: "image/png",
        size: 10,
      }),
    );
    expect(target.kind).toBe("convex");
    expect(target).toMatchObject({ url: expect.any(String) });
    const r = await row(id);
    expect(r).toMatchObject({ status: "pending", store: "media" });
    expect(r?.key).toBeUndefined();
    expect(script.calls).toEqual([]);
    await expect(
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "media",
          owner: "o",
          contentType: "image/png",
          size: 10,
          key: "a.png",
        }),
      ),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "appKeys" },
    });
  });

  test("a Convex store refuses an upload past its single-upload limit", async () => {
    const { t, objects } = setup({ media: { provider: "convex" } });
    await expect(
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "media",
          owner: "o",
          contentType: "video/mp4",
          size: 3 * 1024 * MiB,
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "TOO_LARGE" } });
  });

  test("a custom store without appKeys still gets keyPrefix + id, and refuses an app key", async () => {
    const { t, objects, row } = setup({
      files: {
        provider: "custom",
        endpoint: "http://127.0.0.1:9000",
        bucket: "bkt",
        keyPrefix: "c/",
        capabilities: { appKeys: false },
      },
    });
    const create = (key?: string) =>
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "text/plain",
          size: 1,
          ...(key === undefined ? {} : { key }),
        }),
      );
    const { id, target } = await create();
    if (target.kind !== "put") throw new Error("expected a put target");
    expect(new URL(target.url).pathname).toBe(`/bkt/c/${id}`);
    expect(await row(id)).toMatchObject({ key: `c/${id}`, status: "pending" });
    await expect(create("c/mine.txt")).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "appKeys" },
    });
  });

  test("a 200 MiB upload in a mutation throws CAPABILITY", async () => {
    const { t, objects } = setup({ files: minio });
    await expect(
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "video/mp4",
          size: 200 * MiB,
        }),
      ),
    ).rejects.toMatchObject({
      data: {
        code: "CAPABILITY",
        capability: "multipart",
        message: "multipart uploads start from an action",
      },
    });
  });

  test("contentDisposition on a store without storedHeaders throws CAPABILITY", async () => {
    registerAdapter(
      "s3",
      createFakeAdapter({ capabilities: { storedHeaders: false } }),
    );
    const { t, objects } = setup({ files: minio });
    const create = (contentDisposition?: string) =>
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "application/pdf",
          size: 10,
          ...(contentDisposition === undefined ? {} : { contentDisposition }),
        }),
      );
    await expect(create('attachment; filename="a.pdf"')).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "storedHeaders" },
    });
    await expect(create()).resolves.toMatchObject({ target: { kind: "put" } });
  });

  test("the credentials handle throwing gives CREDENTIALS with no secret text", async () => {
    script.respond = () => {
      throw new Error("could not decrypt sk_live_SUPERSECRET123");
    };
    const { t, objects, rows } = setup({ files: minio });
    const err = await t
      .run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "text/plain",
          size: 1,
        }),
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ data: { code: "CREDENTIALS" } });
    expect(JSON.stringify(err)).not.toContain("SUPERSECRET");
    expect(String((err as Error).message)).not.toContain("SUPERSECRET");
    expect(await rows("objects")).toHaveLength(0);
  });
});

describe("createBatch", () => {
  test("3 keys give 3 targets and 3 pending rows", async () => {
    registerAdapter("s3", createFakeAdapter());
    const { t, objects, row } = setup({ parts: { ...minio, keyPrefix: "p/" } });
    const keys = ["p/1.bin", "p/2.bin", "p/3.bin"];
    const { ids, targets } = await t.run((ctx) =>
      objects.uploadLinks(ctx, {
        store: "parts",
        owner: "worker",
        items: keys.map((key) => ({
          key,
          contentType: "application/octet-stream",
          size: 5,
        })),
      }),
    );
    expect(ids).toHaveLength(3);
    expect(targets.map((x) => x.kind)).toEqual(["put", "put", "put"]);
    for (const [i, key] of keys.entries()) {
      const target = targets[i];
      if (target?.kind !== "put") throw new Error("expected a put target");
      expect(target.url).toContain(`fake://put/${key}?`);
      expect(await row(ids[i] as ObjectId)).toMatchObject({
        key,
        status: "pending",
        owner: "worker",
      });
    }
    expect(script.calls).toHaveLength(1);
  });

  test("each link signs its declared size and, on a fresh key, If-None-Match", async () => {
    const { t, objects, inComponent } = setup({ parts: minio });
    const { ids } = await t.run((ctx) =>
      objects.uploadLinks(ctx, {
        store: "parts",
        owner: "worker",
        items: [{ key: "old.bin", contentType: "text/plain", size: 1 }],
      }),
    );
    await inComponent((ctx) =>
      ctx.db.patch(ids[0] as string, { status: "deleted", deletedAt: NOW }),
    );
    const signedAt = Date.now();
    const { targets } = await t.run((ctx) =>
      objects.uploadLinks(ctx, {
        store: "parts",
        owner: "worker",
        items: [
          { key: "old.bin", contentType: "text/plain", size: 3 },
          { key: "new.bin", contentType: "text/plain", size: 5 },
          { key: "unsized.bin", contentType: "text/plain" },
        ],
      }),
    );
    const headers = targets.map((x) => (x.kind === "put" ? x.headers : {}));
    expect(headers).toEqual([
      { "content-type": "text/plain", "content-length": "3" },
      {
        "content-type": "text/plain",
        "content-length": "5",
        "if-none-match": "*",
      },
      { "content-type": "text/plain", "if-none-match": "*" },
    ]);
    for (const x of targets) {
      if (x.kind !== "put") throw new Error("expected a put target");
      expect(new URL(x.url).searchParams.get("X-Amz-Expires")).toBe("900");
      // The mutation's clock may be a tick past the test's.
      expect(x.expiresAt - signedAt - 900 * 1000).toBeGreaterThanOrEqual(0);
      expect(x.expiresAt - signedAt - 900 * 1000).toBeLessThan(1000);
    }
  });

  test("a repeated key within one batch throws KEY_TAKEN", async () => {
    registerAdapter("s3", createFakeAdapter());
    const { t, objects, rows } = setup({ parts: minio });
    await expect(
      t.run((ctx) =>
        objects.uploadLinks(ctx, {
          store: "parts",
          owner: "w",
          items: [
            { key: "a", contentType: "text/plain", size: 1 },
            { key: "a", contentType: "text/plain", size: 1 },
          ],
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
    expect(await rows("objects")).toHaveLength(0);
  });

  test("501 items in one mutation throw", async () => {
    registerAdapter("s3", createFakeAdapter());
    const { t, objects } = setup({ parts: minio });
    const items = Array.from({ length: 501 }, (_, i) => ({
      key: `k/${i}`,
      contentType: "text/plain",
      size: 1,
    }));
    await expect(
      t.run((ctx) =>
        objects.uploadLinks(ctx, { store: "parts", owner: "w", items }),
      ),
    ).rejects.toThrow(/at most 500/);
  });

  test("size is required on a store with a quota", async () => {
    registerAdapter("s3", createFakeAdapter());
    const { t, objects } = setup({
      parts: { ...minio, quota: { perOwner: { count: 10 } } },
    });
    await expect(
      t.run((ctx) =>
        objects.uploadLinks(ctx, {
          store: "parts",
          owner: "w",
          items: [{ key: "a", contentType: "text/plain" }],
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "QUOTA" } });
  });
});

describe("plainPut", () => {
  const create = (
    objects: Objects,
    t: ReturnType<typeof setup>["t"],
    extra: Record<string, unknown> = {},
    size = 1234,
  ) =>
    t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "user_1",
        contentType: "image/png",
        size,
        plainPut: true,
        ...extra,
      }),
    );

  test("createUpload signs only host, advises the type, and keeps the uploadTtl", async () => {
    const { t, objects, row } = setup({ files: { ...minio, keyPrefix: "u/" } });
    const { id, target } = await create(objects, t);
    if (target.kind !== "put") throw new Error("expected a put target");
    const url = new URL(target.url);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(target.headers).toEqual({ "content-type": "image/png" });
    expect(target.expiresAt).toBe(NOW + 900 * 1000);
    expect(await row(id)).toMatchObject({
      status: "pending",
      declaredSize: 1234,
      linkIssuedAt: NOW,
    });
    await t.finishInProgressScheduledFunctions();
  });

  test("uploadLinks signs only host for every item", async () => {
    registerAdapter("s3", createFakeAdapter());
    const { t, objects, row } = setup({ parts: { ...minio, keyPrefix: "p/" } });
    const { ids, targets } = await t.run((ctx) =>
      objects.uploadLinks(ctx, {
        store: "parts",
        owner: "w",
        plainPut: true,
        items: [
          { key: "p/1", contentType: "text/plain", size: 5 },
          { key: "p/2", contentType: "text/plain", size: 6 },
        ],
      }),
    );
    for (const target of targets) {
      if (target.kind !== "put") throw new Error("expected a put target");
      expect(target.url).toContain("signedHeaders=host");
      expect(target.headers).toEqual({ "content-type": "text/plain" });
    }
    expect(await row(ids[0] as ObjectId)).toMatchObject({
      status: "pending",
      linkIssuedAt: NOW,
    });
  });

  test("without plainPut the links are signed as in 0.1.2", async () => {
    const { t, objects } = setup({ files: minio });
    const { target } = await create(objects, t, { plainPut: false });
    if (target.kind !== "put") throw new Error("expected a put target");
    expect(
      new URL(target.url).searchParams.get("X-Amz-SignedHeaders"),
    ).toContain("content-length");
  });

  test("a store with cacheControl refuses it", async () => {
    const { t, objects, rows } = setup({
      files: { ...minio, cacheControl: "private" },
    });
    await expect(create(objects, t)).rejects.toMatchObject({
      data: {
        code: "CAPABILITY",
        capability: "plainPut",
        message: expect.stringContaining("is not supported by this store"),
      },
    });
    expect(await rows("objects")).toHaveLength(0);
  });

  test("an immutable store refuses it", async () => {
    const { t, objects } = setup({ files: { ...minio, immutable: true } });
    await expect(create(objects, t)).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "plainPut" },
    });
  });

  test("contentDisposition refuses it", async () => {
    const { t, objects } = setup({ files: minio });
    await expect(
      create(objects, t, { contentDisposition: 'attachment; filename="a"' }),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "plainPut" },
    });
  });

  test("a multipart-sized upload is refused from a mutation and from an action", async () => {
    const { t, objects, rows } = setup({ files: minio });
    await expect(create(objects, t, {}, 200 * MiB)).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "plainPut" },
    });
    const err = await t
      .action((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "video/mp4",
          size: 200 * MiB,
          plainPut: true,
        }),
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      data: { code: "CAPABILITY", capability: "plainPut" },
    });
    expect(await rows("objects")).toHaveLength(0);
  });

  test("uploadLinks refuses a multipart-sized item", async () => {
    const { t, objects } = setup({ files: minio });
    await expect(
      t.run((ctx) =>
        objects.uploadLinks(ctx, {
          store: "files",
          owner: "o",
          plainPut: true,
          items: [{ key: "a", contentType: "video/mp4", size: 200 * MiB }],
        }),
      ),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "plainPut" },
    });
  });

  test("maxSize, accept, key rules and KEY_TAKEN still refuse", async () => {
    const { t, objects } = setup({
      files: {
        ...minio,
        keyPrefix: "u/",
        maxSize: 100,
        accept: ["image/*"],
      },
    });
    await expect(create(objects, t)).rejects.toMatchObject({
      data: { code: "TOO_LARGE" },
    });
    await expect(
      create(objects, t, { contentType: "text/plain" }, 10),
    ).rejects.toMatchObject({ data: { code: "TYPE_REFUSED" } });
    await expect(
      create(objects, t, { key: "other/a.png" }, 10),
    ).rejects.toMatchObject({ data: { code: "KEY_INVALID" } });
    await create(objects, t, { key: "u/a.png" }, 10);
    await expect(
      create(objects, t, { key: "u/a.png" }, 10),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
  });

  test("the quota still refuses", async () => {
    const { t, objects } = setup({
      files: { ...minio, quota: { perOwner: { count: 1 } } },
    });
    await create(objects, t, {}, 10);
    await expect(create(objects, t, {}, 10)).rejects.toMatchObject({
      data: { code: "QUOTA" },
    });
  });

  test("a Convex store takes it and returns its upload URL", async () => {
    const { t, objects } = setup({ media: { provider: "convex" } });
    const { target } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "media",
        owner: "o",
        contentType: "image/png",
        size: 10,
        plainPut: true,
      }),
    );
    expect(target.kind).toBe("convex");
  });

  test("sizes at the multipart threshold and past maxSinglePut are refused on their own branches", async () => {
    const { t, objects } = setup({
      files: { ...minio, multipartThreshold: 10 * MiB },
    });
    await create(objects, t, {}, 10 * MiB - 1);
    await expect(create(objects, t, {}, 10 * MiB)).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "plainPut" },
    });
    registerAdapter(
      "s3",
      createFakeAdapter({ capabilities: { maxSinglePut: 5 * MiB } }),
    );
    const small = setup({
      files: { ...minio, multipartThreshold: 100 * MiB },
    });
    await expect(
      create(small.objects, small.t, {}, 5 * MiB + 1),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "plainPut" },
    });
  });

  test("an oversized upload reports TOO_LARGE before CAPABILITY plainPut", async () => {
    const { t, objects } = setup({ files: { ...minio, maxSize: 100 } });
    await expect(create(objects, t, {}, 200 * MiB)).rejects.toMatchObject({
      data: { code: "TOO_LARGE" },
    });
  });

  test("on a store without multipart a size past the threshold is a single PUT and is accepted", async () => {
    const { t, objects } = setup({
      files: {
        ...minio,
        provider: "custom",
        capabilities: { multipart: false },
        multipartThreshold: 10 * MiB,
      },
    });
    const { target } = await create(objects, t, {}, 20 * MiB);
    expect(target.kind).toBe("put");
  });
});

describe("plainPut without a declared type", () => {
  const files = { ...minio, keyPrefix: "u/" };

  test("registers a row with no type and a target without content-type", async () => {
    const { t, objects, row } = setup({ files });
    const { id, target } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        size: 5,
        plainPut: true,
      }),
    );
    if (target.kind !== "put") throw new Error("expected a put target");
    expect(target.headers).toEqual({});
    expect(new URL(target.url).searchParams.get("X-Amz-SignedHeaders")).toBe(
      "host",
    );
    const r = await row(id);
    expect(r).toMatchObject({ status: "pending" });
    expect(r?.contentType).toBeUndefined();
    await t.finishInProgressScheduledFunctions();
  });

  test("a store with accept refuses a missing type", async () => {
    const { t, objects } = setup({ files: { ...files, accept: ["image/*"] } });
    await expect(
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          size: 5,
          plainPut: true,
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "TYPE_REFUSED" } });
  });

  test("without plainPut a missing type is a plain Error", async () => {
    const { t, objects } = setup({ files });
    const err = await t
      .run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          size: 5,
        } as never),
      )
      .catch((e: unknown) => e);
    expect(String((err as Error).message)).toContain(
      "contentType is required unless plainPut is set",
    );
    expect((err as { data?: { code?: string } }).data?.code).toBeUndefined();
  });

  test("uploadLinks items may omit the type with plainPut, and not without", async () => {
    registerAdapter("s3", createFakeAdapter());
    const { t, objects, row } = setup({ files });
    const { ids, targets } = await t.run((ctx) =>
      objects.uploadLinks(ctx, {
        store: "files",
        owner: "o",
        plainPut: true,
        items: [{ key: "u/a", size: 1 }],
      }),
    );
    const target = targets[0];
    if (target?.kind !== "put") throw new Error("expected a put target");
    expect(target.headers).toEqual({});
    expect((await row(ids[0] as ObjectId))?.contentType).toBeUndefined();
    await expect(
      t.run((ctx) =>
        objects.uploadLinks(ctx, {
          store: "files",
          owner: "o",
          items: [{ key: "u/b", size: 1 }] as never,
        }),
      ),
    ).rejects.toThrow("contentType is required unless plainPut is set");
  });
});

describe("uploadTarget", () => {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const reSign = (
    objects: Objects,
    t: ReturnType<typeof setup>["t"],
    input: Parameters<Objects["uploadTarget"]>[1],
  ) => t.run((ctx) => objects.uploadTarget(ctx, input));

  test("re-signs a hardened upload: same key, headers and conditions, a fresh expiry", async () => {
    const { t, objects, row } = setup({ files: { ...minio, keyPrefix: "u/" } });
    const first = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "image/png",
        size: 1234,
      }),
    );
    vi.setSystemTime(NOW + 10 * MIN);
    const target = await reSign(objects, t, { id: first.id, owner: "o" });
    if (target.kind !== "put" || first.target.kind !== "put") {
      throw new Error("expected put targets");
    }
    const url = new URL(target.url);
    expect(url.pathname).toBe(new URL(first.target.url).pathname);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host;if-none-match",
    );
    expect(target.headers).toEqual(first.target.headers);
    expect(target.expiresAt).toBe(NOW + 10 * MIN + 900 * 1000);
    expect(await row(first.id)).toMatchObject({
      status: "pending",
      linkIssuedAt: NOW + 10 * MIN,
    });
  });

  test("re-signs a plain upload plain, from createUpload and uploadLinks alike", async () => {
    const { t, objects, row } = setup({ files: minio });
    const one = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        size: 3,
        plainPut: true,
      }),
    );
    const many = await t.run((ctx) =>
      objects.uploadLinks(ctx, {
        store: "files",
        owner: "o",
        plainPut: true,
        items: [{ key: "a.txt", contentType: "text/plain", size: 3 }],
      }),
    );
    expect(await row(one.id)).toMatchObject({ plainLink: true });
    for (const id of [one.id, many.ids[0] as ObjectId]) {
      const target = await reSign(objects, t, { id, owner: "o" });
      if (target.kind !== "put") throw new Error("expected a put target");
      expect(new URL(target.url).searchParams.get("X-Amz-SignedHeaders")).toBe(
        "host",
      );
    }
  });

  test("a hardened upload is not recorded plain", async () => {
    const { t, objects, row } = setup({ files: minio });
    const { id } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "text/plain",
        size: 3,
      }),
    );
    expect((await row(id))?.plainLink).toBeUndefined();
  });

  test("re-signs a Convex upload with a new upload URL", async () => {
    const { t, objects, row } = setup({ media: { provider: "convex" } });
    const { id } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "media",
        owner: "o",
        contentType: "image/png",
        size: 10,
      }),
    );
    const target = await reSign(objects, t, { id, owner: "o" });
    expect(target).toMatchObject({ kind: "convex", url: expect.any(String) });
    expect((await row(id))?.linkIssuedAt).toBeUndefined();
  });

  test("re-signs until the upload's pendingTtl from its creation has passed, then refuses NOT_READY", async () => {
    const { t, objects, row } = setup({
      files: { ...minio, pendingTtl: "1h" },
    });
    const upload = () =>
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "text/plain",
          size: 3,
        }),
      );
    const before = await upload();
    const after = await upload();
    const deadline = ((await row(before.id))?.createdAt as number) + HOUR;
    vi.setSystemTime(deadline - 1);
    await expect(
      reSign(objects, t, { id: before.id, owner: "o" }),
    ).resolves.toMatchObject({ kind: "put" });
    vi.setSystemTime(((await row(after.id))?.createdAt as number) + HOUR + 1);
    await expect(
      reSign(objects, t, { id: after.id, owner: "o" }),
    ).rejects.toMatchObject({
      data: {
        code: "NOT_READY",
        message: expect.stringContaining("pendingTtl"),
      },
    });
    // Exactly at the deadline it is still allowed.
    const at = await upload();
    vi.setSystemTime(((await row(at.id))?.createdAt as number) + HOUR);
    await expect(
      reSign(objects, t, { id: at.id, owner: "o" }),
    ).resolves.toMatchObject({ kind: "put" });
    // The first one too, though its re-sign pushed its sweep back.
    await expect(
      reSign(objects, t, { id: before.id, owner: "o" }),
    ).rejects.toMatchObject({ data: { code: "NOT_READY" } });
  });

  test("the cap follows the pendingTtl the upload was created under, not a newer config's", async () => {
    const { t, component, objects, row } = setup({
      files: { ...minio, pendingTtl: "1h" },
    });
    const longer = new Objects(component, {
      credentials,
      stores: { files: { ...minio, pendingTtl: "3h" } },
    });
    const shorter = new Objects(component, {
      credentials,
      stores: { files: { ...minio, pendingTtl: "30m" } },
    });
    const made = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "text/plain",
        size: 3,
      }),
    );
    const createdAt = (await row(made.id))?.createdAt as number;
    // Past an hour, under a newer config of three hours: refused.
    vi.setSystemTime(createdAt + HOUR + 1);
    await expect(
      t.run((ctx) => longer.uploadTarget(ctx, { id: made.id, owner: "o" })),
    ).rejects.toMatchObject({ data: { code: "NOT_READY" } });
    // Within the hour, under a newer config of half an hour: allowed.
    const again = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "text/plain",
        size: 3,
      }),
    );
    vi.setSystemTime(((await row(again.id))?.createdAt as number) + 45 * MIN);
    await expect(
      t.run((ctx) => shorter.uploadTarget(ctx, { id: again.id, owner: "o" })),
    ).resolves.toMatchObject({ kind: "put" });
  });

  test("refuses another owner's or tenant's upload NOT_FOUND", async () => {
    const { t, objects } = setup({ files: minio });
    const mine = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "text/plain",
        size: 3,
      }),
    );
    const theirs = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        tenant: "t1",
        contentType: "text/plain",
        size: 3,
      }),
    );
    for (const input of [
      { id: mine.id, owner: "someone else" },
      { id: mine.id, owner: "o", tenant: "t1" },
      { id: theirs.id, owner: "o" },
      { id: theirs.id, owner: "o", tenant: "t2" },
      { id: "not an id" as ObjectId, owner: "o" },
    ]) {
      await expect(reSign(objects, t, input)).rejects.toMatchObject({
        data: { code: "NOT_FOUND" },
      });
    }
    await expect(
      reSign(objects, t, { id: theirs.id, owner: "o", tenant: "t1" }),
    ).resolves.toMatchObject({ kind: "put" });
  });
});

describe("uploadTarget over time", () => {
  const MIN = 60_000;
  const files = { ...minio, pendingTtl: "20m", uploadTtl: "15m" };

  test("moves the link's issue time and pushes the pending expiry back to cover it", async () => {
    const { t, objects, row, dues, create, until } = fakeSetup({ files });
    const { id } = await create();
    await until(NOW + 10 * MIN);
    const at = Date.now();
    await t.run((ctx) => objects.uploadTarget(ctx, { id, owner: "user_1" }));
    const r = await row(id);
    const issued = r?.linkIssuedAt as number;
    expect(issued - at).toBeGreaterThanOrEqual(0);
    expect(issued - at).toBeLessThan(1000);
    expect(r?.pendingExpiresAt).toBe(issued + 15 * MIN);
    expect(await dues(id)).toContain(issued + 15 * MIN);
  });

  test("a pending expiry already later than the new link stays", async () => {
    const { t, objects, row, create, until } = fakeSetup({
      files: { ...minio, pendingTtl: "1h", uploadTtl: "15m" },
    });
    const { id } = await create();
    await until(NOW + 10 * MIN);
    await t.run((ctx) => objects.uploadTarget(ctx, { id, owner: "user_1" }));
    expect(await row(id)).toMatchObject({ pendingExpiresAt: NOW + 60 * MIN });
  });

  test("the sweep waits for the new link, then still runs: bytes sent through it are accepted", async () => {
    const { t, objects, row, create, until, upload } = fakeSetup({ files });
    const { id, key } = await create();
    await until(NOW + 10 * MIN);
    await t.run((ctx) => objects.uploadTarget(ctx, { id, owner: "user_1" }));
    // Past the old pending expiry: the upload is not swept yet.
    await until(NOW + 21 * MIN);
    expect(await row(id)).toMatchObject({ status: "pending" });
    expect((await row(id))?.completedBy).toBeUndefined();
    await upload(key, "hello", "image/png");
    // Past the new one: the sweep runs and verifies the bytes.
    await until(NOW + 26 * MIN);
    expect(await row(id)).toMatchObject({ status: "ready" });
  });

  test("an upload never sent through the new link is swept once it expires", async () => {
    const { t, objects, row, create, until } = fakeSetup({ files });
    const { id } = await create();
    await until(NOW + 10 * MIN);
    await t.run((ctx) => objects.uploadTarget(ctx, { id, owner: "user_1" }));
    await until(NOW + 21 * MIN);
    expect(await row(id)).toMatchObject({ status: "pending" });
    // The sweep finds nothing and removes the upload from the register.
    await until(NOW + 26 * MIN);
    expect(await row(id)).toBeNull();
  });

  test("completeUpload after a re-signed PUT verifies as usual", async () => {
    const { t, objects, row, create, settle, upload } = fakeSetup({ files });
    const { id, key } = await create();
    await t.run((ctx) => objects.uploadTarget(ctx, { id, owner: "user_1" }));
    await upload(key, "hello", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect(await row(id)).toMatchObject({ status: "ready", size: 5 });
  });

  test("refuses an upload that isn't pending, is reported, or is a transfer's destination NOT_READY", async () => {
    const { t, objects, create, ready, upload } = fakeSetup({ files });
    const target = (id: ObjectId) =>
      t.run((ctx) => objects.uploadTarget(ctx, { id, owner: "user_1" }));
    const done = await ready();
    await expect(target(done.id)).rejects.toMatchObject({
      data: { code: "NOT_READY" },
    });
    const sent = await create();
    await upload(sent.key, "hello", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id: sent.id }));
    await expect(target(sent.id)).rejects.toMatchObject({
      data: { code: "NOT_READY" },
    });
    await t.run((ctx) =>
      objects.copy(ctx, {
        from: done.id,
        to: { store: "files", key: "c.png" },
      }),
    );
    const dest = await t.run((ctx) => objects.getByKey(ctx, "files", "c.png"));
    expect(dest?.status).toBe("pending");
    await expect(target(dest?.id as ObjectId)).rejects.toMatchObject({
      data: { code: "NOT_READY" },
    });
  });

  test("refuses a multipart upload CAPABILITY multipart, with or without its uploadId yet", async () => {
    const { t, objects, inComponent } = fakeSetup({
      files: { ...files, multipartThreshold: "32 MiB" },
    });
    const { id } = await t.action((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "user_1",
        contentType: "video/mp4",
        size: 40 * MiB,
      }),
    );
    const target = () =>
      t.run((ctx) => objects.uploadTarget(ctx, { id, owner: "user_1" }));
    await expect(target()).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "multipart" },
    });
    // Past its pendingTtl too, a multipart upload is refused as multipart.
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await expect(target()).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "multipart" },
    });
    // As between `startMultipart`'s insert and its `setUploadId`.
    await inComponent((ctx) => ctx.db.patch(id, { uploadId: undefined }));
    await expect(target()).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "multipart" },
    });
  });
});

describe("uploadLinks expiresAt and overwrite", () => {
  const HOUR = 3_600_000;
  const files = { ...minio, keyPrefix: "" };
  const links = (
    h: ReturnType<typeof fakeSetup>,
    input: Partial<Parameters<Objects["uploadLinks"]>[1]> & {
      items: {
        key: string;
        contentType: string;
        size?: number;
        expiresAt?: number;
      }[];
    },
  ) =>
    h.t.run((ctx) =>
      h.objects.uploadLinks(ctx, {
        store: "files",
        owner: "user_1",
        ...input,
      } as Parameters<Objects["uploadLinks"]>[1]),
    );

  test("an item's expiresAt deletes its object then; another item keeps none", async () => {
    const h = fakeSetup({ files });
    const { ids } = await links(h, {
      items: [
        {
          key: "a.txt",
          contentType: "text/plain",
          size: 5,
          expiresAt: NOW + HOUR,
        },
        { key: "b.txt", contentType: "text/plain", size: 5 },
      ],
    });
    for (const key of ["a.txt", "b.txt"])
      await h.upload(key, "hello", "text/plain");
    await h.t.run((ctx) => h.objects.completeUpload(ctx, { ids }));
    await h.settle();
    expect(await h.row(ids[0] as string)).toMatchObject({
      status: "ready",
      expiresAt: NOW + HOUR,
    });
    await h.until(NOW + HOUR);
    expect(await h.row(ids[0] as string)).toMatchObject({ status: "deleted" });
    expect(await h.row(ids[1] as string)).toMatchObject({ status: "ready" });
  });

  test("overwrite replaces the owner's ready objects and registers the rest, in item order", async () => {
    const h = fakeSetup({ files });
    const old = await h.ready(
      { key: "a.txt", contentType: "text/plain" },
      "hello",
    );
    const { ids, targets } = await links(h, {
      overwrite: true,
      items: [
        { key: "b.txt", contentType: "text/plain", size: 3 },
        {
          key: "a.txt",
          contentType: "text/csv",
          size: 7,
          expiresAt: NOW + HOUR,
        },
      ],
    });
    expect(ids[1]).toBe(old.id);
    expect(ids[0]).not.toBe(old.id);
    expect(targets.map((t) => t.kind)).toEqual(["put", "put"]);
    expect(await h.row(old.id)).toMatchObject({
      status: "replacing",
      replacing: {
        declaredSize: 7,
        contentType: "text/csv",
        expiresAt: NOW + HOUR,
      },
    });
    await h.upload("b.txt", "new", "text/plain");
    await h.upload("a.txt", "newer!!", "text/csv");
    await h.t.run((ctx) => h.objects.completeUpload(ctx, { ids }));
    await h.settle();
    expect(await h.row(old.id)).toMatchObject({
      status: "ready",
      key: "a.txt",
      size: 7,
      contentType: "text/csv",
      expiresAt: NOW + HOUR,
    });
    expect(await h.row(ids[0] as string)).toMatchObject({
      status: "ready",
      key: "b.txt",
      size: 3,
    });
    expect(script.uploaded).toMatchObject([
      { id: old.id, replaced: false },
      { replaced: false },
      { replaced: true },
    ]);
  });

  test("the quota counts a replaced item once, and a new one once", async () => {
    const h = fakeSetup({
      files: { ...files, quota: { perOwner: { count: 2, bytes: 100 } } },
    });
    await h.ready({ key: "a.txt", contentType: "text/plain" }, "hello");
    await links(h, {
      overwrite: true,
      items: [
        { key: "a.txt", contentType: "text/plain", size: 9 },
        { key: "b.txt", contentType: "text/plain", size: 3 },
      ],
    });
    expect(await h.rows("usage")).toMatchObject([{ count: 2, bytes: 9 + 3 }]);
    expect(await h.rows("objects")).toHaveLength(2);
  });

  test("keys overwrite can't take are KEY_TAKEN, and nothing is registered", async () => {
    const h = fakeSetup({ files });
    await h.ready({
      key: "theirs.txt",
      contentType: "text/plain",
      owner: "user_2",
    });
    await h.ready({
      key: "tenant.txt",
      contentType: "text/plain",
      tenant: "t1",
    });
    await h.create({ key: "pending.txt", contentType: "text/plain" });
    const own = await h.ready({ contentType: "text/plain" });
    const before = await h.rows("objects");
    for (const key of ["theirs.txt", "tenant.txt", "pending.txt", own.key]) {
      await expect(
        links(h, {
          overwrite: true,
          items: [
            { key: "fresh.txt", contentType: "text/plain", size: 1 },
            { key, contentType: "text/plain", size: 1 },
          ],
        }),
        key,
      ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
    }
    expect(await h.rows("objects")).toEqual(before);
  });

  test("a key repeated in one batch is KEY_TAKEN, with or without overwrite", async () => {
    const h = fakeSetup({ files });
    await h.ready({ key: "a.txt", contentType: "text/plain" });
    for (const [overwrite, key] of [
      [true, "a.txt"],
      [true, "n.txt"],
      [false, "n.txt"],
    ] as const) {
      await expect(
        links(h, {
          overwrite,
          items: [
            { key, contentType: "text/plain", size: 1 },
            { key, contentType: "text/plain", size: 1 },
          ],
        }),
      ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
    }
  });

  test("from an action, a key named twice across chunks is refused before any chunk commits", async () => {
    const h = fakeSetup({ files });
    const items = Array.from({ length: 1001 }, (_, i) => ({
      key: `k/${i}`,
      contentType: "text/plain",
      size: 1,
    }));
    items[1000] = { key: "k/3", contentType: "text/plain", size: 1 };
    await expect(
      h.t.action((ctx) =>
        h.objects.uploadLinks(ctx, {
          store: "files",
          owner: "user_1",
          overwrite: true,
          items,
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
    expect(await h.rows("objects")).toEqual([]);
  });

  test("from an action, a non-finite expiry in a later chunk is refused before any chunk commits", async () => {
    const h = fakeSetup({ files });
    const items: {
      key: string;
      contentType: string;
      size: number;
      expiresAt?: number;
    }[] = Array.from({ length: 501 }, (_, i) => ({
      key: `k/${i}`,
      contentType: "text/plain",
      size: 1,
    }));
    items[500] = { ...items[500], key: "k/500", expiresAt: Number.NaN };
    const call = h.t.action((ctx) =>
      h.objects.uploadLinks(ctx, { store: "files", owner: "user_1", items }),
    );
    await expect(call).rejects.toThrow(
      "expiresAt must be a finite time (ms since the epoch), got NaN",
    );
    await expect(call).rejects.not.toBeInstanceOf(ObjectsError);
    expect(await h.rows("objects")).toEqual([]);
  });

  test.each([
    ["an immutable store with overwrite", "IMMUTABLE"],
    ["a Convex store", "CAPABILITY"],
    ["an unknown store", "NOT_FOUND"],
  ] as const)(
    "a repeated key on %s fails as createBatch does at any length",
    async (_case, code) => {
      const messages: unknown[] = [];
      for (const length of [10, 501]) {
        const h = fakeSetup({
          files,
          locked: { ...minio, bucket: "bkt2", immutable: true },
          conv: { provider: "convex" },
        });
        const store =
          code === "IMMUTABLE"
            ? "locked"
            : code === "CAPABILITY"
              ? "conv"
              : "nowhere";
        const items = Array.from({ length }, (_, i) => ({
          key: `k/${i === 5 ? 1 : i}`,
          contentType: "text/plain",
          size: 1,
        }));
        const call = h.t.action((ctx) =>
          h.objects.uploadLinks(ctx, {
            store,
            owner: "user_1",
            ...(code === "IMMUTABLE" ? { overwrite: true } : {}),
            items,
          }),
        );
        const error = await call.then(
          () => null,
          (e: ObjectsError) => e,
        );
        expect(error, `${length} items`).toMatchObject({ data: { code } });
        messages.push(error?.data.message);
        expect(await h.rows("objects")).toEqual([]);
        resetAdapters();
      }
      // The same refusal, word for word.
      expect(messages[1]).toBe(messages[0]);
    },
  );

  test("overwrite with plainPut and a repeated key fails on the combination at any length", async () => {
    for (const length of [10, 501]) {
      const h = fakeSetup({ files });
      const items = Array.from({ length }, (_, i) => ({
        key: `k/${i === 5 ? 1 : i}`,
        contentType: "text/plain",
        size: 1,
      }));
      await expect(
        h.t.action((ctx) =>
          h.objects.uploadLinks(ctx, {
            store: "files",
            owner: "user_1",
            plainPut: true,
            overwrite: true,
            items,
          } as Parameters<typeof h.objects.uploadLinks>[1]),
        ),
        `${length} items`,
      ).rejects.toThrow("overwrite and plainPut can't be combined");
      expect(await h.rows("objects")).toEqual([]);
      resetAdapters();
    }
  });

  test("a repeated key and a non-finite expiry fail the same way at any length", async () => {
    for (const length of [10, 501]) {
      const h = fakeSetup({ files });
      const items: {
        key: string;
        contentType: string;
        size: number;
        expiresAt?: number;
      }[] = Array.from({ length }, (_, i) => ({
        key: `k/${i}`,
        contentType: "text/plain",
        size: 1,
      }));
      // A key named twice before the bad expiry: createBatch checks every
      // expiry first.
      items[5] = { ...items[5], key: "k/1" } as (typeof items)[number];
      items[length - 1] = {
        ...items[length - 1],
        expiresAt: Number.NaN,
      } as (typeof items)[number];
      await expect(
        h.t.action((ctx) =>
          h.objects.uploadLinks(ctx, {
            store: "files",
            owner: "user_1",
            items,
          }),
        ),
      ).rejects.toThrow("expiresAt must be a finite time");
      expect(await h.rows("objects")).toEqual([]);
      resetAdapters();
    }
  });

  test("refused on an immutable store, with plainPut, with a non-finite expiry, and without an overwritten item's size", async () => {
    const h = fakeSetup({
      files,
      locked: { ...minio, bucket: "bkt2", immutable: true },
      counted: { ...minio, bucket: "bkt3", quota: { perOwner: { count: 9 } } },
    });
    await h.ready({ key: "a.txt", contentType: "text/plain" });
    await h.ready({
      store: "counted",
      key: "c.txt",
      contentType: "text/plain",
    });
    await expect(
      links(h, {
        store: "locked",
        overwrite: true,
        items: [{ key: "x", contentType: "text/plain", size: 1 }],
      }),
    ).rejects.toMatchObject({ data: { code: "IMMUTABLE" } });
    await expect(
      links(h, {
        items: [
          {
            key: "n",
            contentType: "text/plain",
            size: 1,
            expiresAt: Number.NaN,
          },
        ],
      }),
    ).rejects.toThrow("expiresAt must be a finite time");
    const plain = links(h, {
      overwrite: true,
      plainPut: true,
      items: [{ key: "x", contentType: "text/plain", size: 1 }],
    } as never);
    await expect(plain).rejects.toThrow("overwrite and plainPut");
    for (const [store, key] of [
      ["files", "a.txt"],
      ["counted", "c.txt"],
    ]) {
      await expect(
        links(h, {
          store,
          overwrite: true,
          items: [{ key: key as string, contentType: "text/plain" }],
        }),
      ).rejects.toThrow("needs its size");
    }
  });

  test("a ready object with a type change in progress is NOT_READY", async () => {
    const h = fakeSetup({ files });
    const { id } = await h.ready({ key: "a.txt", contentType: "text/plain" });
    await h.t.run((ctx) =>
      h.objects.updateMetadata(ctx, id, { contentType: "text/csv" }),
    );
    await expect(
      links(h, {
        overwrite: true,
        items: [{ key: "a.txt", contentType: "text/plain", size: 1 }],
      }),
    ).rejects.toMatchObject({ data: { code: "NOT_READY" } });
  });

  test("as in 0.2.1, a missing size on a quota store is QUOTA before a missing type", async () => {
    const h = fakeSetup({
      files: { ...files, quota: { perOwner: { bytes: 100 } } },
    });
    await expect(
      links(h, { items: [{ key: "a" } as never] }),
    ).rejects.toMatchObject({ data: { code: "QUOTA" } });
  });

  test("as in 0.2.1, an empty batch still checks the owner's count against a lowered limit", async () => {
    const h = fakeSetup({
      files: { ...files, quota: { perOwner: { count: 2 } } },
    });
    await h.ready({ key: "a.txt", contentType: "text/plain" });
    await h.ready({ key: "b.txt", contentType: "text/plain" });
    const lowered = new Objects(h.objects.component, {
      ...h.objects.options,
      stores: { files: { ...files, quota: { perOwner: { count: 1 } } } },
    });
    await expect(
      h.t.run((ctx) =>
        lowered.uploadLinks(ctx, {
          store: "files",
          owner: "user_1",
          items: [],
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "QUOTA" } });
  });

  test("a batch of replaces only reserves no count, so an owner over a lowered count limit may overwrite", async () => {
    const h = fakeSetup({
      files: { ...files, quota: { perOwner: { count: 2 } } },
    });
    const a = await h.ready({ key: "a.txt", contentType: "text/plain" });
    await h.ready({ key: "b.txt", contentType: "text/plain" });
    const lowered = new Objects(h.objects.component, {
      ...h.objects.options,
      stores: { files: { ...files, quota: { perOwner: { count: 1 } } } },
    });
    const { ids } = await h.t.run((ctx) =>
      lowered.uploadLinks(ctx, {
        store: "files",
        owner: "user_1",
        overwrite: true,
        items: [{ key: "a.txt", contentType: "text/plain", size: 3 }],
      }),
    );
    expect(ids).toEqual([a.id]);
  });
});

describe("a long uploadLinks list from an action", () => {
  const files = { ...minio, keyPrefix: "" };
  type Item = {
    key: string;
    contentType?: string;
    size?: number;
    expiresAt?: number;
  };
  const good = (i: number) => ({
    key: `k/${i}`,
    contentType: "text/plain",
    size: 1,
  });
  /** What a call threw, comparable across lengths: its code (none for a plain `Error`) and message. */
  const refusal = async (call: Promise<unknown>) => {
    const e = await call.then(
      () => null,
      (error: unknown) => error,
    );
    if (e === null) return null;
    if (e instanceof ObjectsError) {
      return { code: e.data.code, message: e.data.message };
    }
    return { code: undefined, message: (e as Error).message };
  };
  const stores = {
    files,
    quota: {
      ...minio,
      bucket: "q",
      keyPrefix: "",
      quota: { perOwner: { bytes: 1e9 } },
    },
    small: { ...minio, bucket: "s", keyPrefix: "", maxSize: 10 },
    typed: { ...minio, bucket: "t", keyPrefix: "", accept: ["image/*"] },
    under: { ...minio, bucket: "u", keyPrefix: "in/" },
  };
  /** The item at `at` breaks a rule; every other item is fine. */
  const cases: [
    string,
    keyof typeof stores,
    (i: number) => Item,
    { plainPut?: true; overwrite?: true; code?: string; message: string },
  ][] = [
    [
      "a missing contentType",
      "files",
      (i) => ({ key: `k/${i}`, size: 1 }),
      { message: "contentType is required unless plainPut is set" },
    ],
    [
      "a missing contentType, with overwrite",
      "files",
      (i) => ({ key: `k/${i}`, size: 1 }),
      {
        overwrite: true,
        message: "contentType is required unless plainPut is set",
      },
    ],
    [
      "a missing size on a store with a quota",
      "quota",
      (i) => ({ key: `k/${i}`, contentType: "text/plain" }),
      {
        code: "QUOTA",
        message: 'store "quota" has a quota, so every item needs a size',
      },
    ],
    [
      "a size over the store's maxSize",
      "small",
      (i) => ({ ...good(i), size: 11 }),
      {
        code: "TOO_LARGE",
        message: '11 bytes is over store "small"\'s limit of 10',
      },
    ],
    [
      "a size that is no whole number",
      "files",
      (i) => ({ ...good(i), size: 1.5 }),
      { message: "size must be a whole number of bytes, got 1.5" },
    ],
    [
      "a type the store doesn't accept",
      "typed",
      (i) => good(i),
      {
        code: "TYPE_REFUSED",
        message: 'store "typed" does not accept text/plain (accepts image/*)',
      },
    ],
    [
      "no type with plainPut on a store with accept",
      "typed",
      (i) => ({ key: `k/${i}`, size: 1 }),
      {
        plainPut: true,
        code: "TYPE_REFUSED",
        message:
          'store "typed" accepts only image/*, so an upload needs a declared content type',
      },
    ],
    [
      "a multipart-sized item with plainPut",
      "files",
      (i) => ({ ...good(i), size: 200 * MiB }),
      {
        plainPut: true,
        code: "CAPABILITY",
        message: `a plain upload link for ${200 * MiB} bytes (it needs a multipart upload) is not supported by this store (plainPut)`,
      },
    ],
    [
      "a key with an empty segment",
      "files",
      (i) => ({ ...good(i), key: `k//${i}` }),
      {
        code: "KEY_INVALID",
        message: "invalid key: empty segment (leading, trailing or double /)",
      },
    ],
    [
      "a key with a lone surrogate",
      "files",
      (i) => ({ ...good(i), key: `k/${i}\uD800` }),
      {
        code: "KEY_INVALID",
        message: "invalid key: not well-formed Unicode (a lone surrogate)",
      },
    ],
    [
      "a key outside the store's keyPrefix",
      "under",
      (i) => ({ ...good(i), key: `out/${i}` }),
      {
        code: "KEY_INVALID",
        message:
          'invalid key: "out/LAST" is not under store "under"\'s prefix "in/"',
      },
    ],
  ];

  test.each(cases)(
    "%s in a later chunk is refused before any chunk commits, as in one transaction",
    async (_case, store, bad, expected) => {
      const { plainPut, overwrite, code, message } = expected;
      const seen: unknown[] = [];
      for (const length of [10, 501, 1001]) {
        const h = fakeSetup(stores);
        const prefix = store === "under" ? "in/" : "";
        const items = Array.from({ length }, (_, i) => ({
          ...good(i),
          key: `${prefix}k/${i}`,
          // Every other item fits the store.
          ...(store === "typed" ? { contentType: "image/png" } : {}),
        })) as Item[];
        items[length - 1] = bad(length - 1);
        const call = h.t.action((ctx) =>
          h.objects.uploadLinks(ctx, {
            store,
            owner: "user_1",
            ...(plainPut ? { plainPut } : {}),
            ...(overwrite ? { overwrite } : {}),
            items,
          } as Parameters<Objects["uploadLinks"]>[1]),
        );
        const got = await refusal(call);
        expect(got, `${length} items`).toEqual({
          code,
          message: message.replace("LAST", String(length - 1)),
        });
        seen.push({
          ...got,
          // The one key that names its item's index.
          message: message.includes("LAST")
            ? got?.message.replace(`out/${length - 1}`, "out/LAST")
            : got?.message,
        });
        expect(await h.rows("objects"), `${length} items`).toEqual([]);
        resetAdapters();
      }
      // The one-transaction refusal, word for word in convex-test (on a
      // deployment a plain Error from a chunk's mutation is wrapped).
      expect(seen[1]).toEqual(seen[0]);
      expect(seen[2]).toEqual(seen[0]);
    },
  );

  test.each([
    [
      "a missing type",
      (i: number): Item => ({ key: `k/${i}`, size: 1 }),
      {
        code: undefined,
        message: "contentType is required unless plainPut is set",
      },
    ],
    [
      "an unsafe key",
      (i: number): Item => ({ ...good(i), key: `k/../${i}` }),
      { code: "KEY_INVALID", message: 'invalid key: "." or ".." segment' },
    ],
  ])(
    "%s in the last item is refused before an earlier item's key is found taken, in one transaction and across chunks",
    async (_case, bad, expected) => {
      for (const length of [10, 501]) {
        const h = fakeSetup({ files });
        await h.ready({ key: "k/0", contentType: "text/plain" });
        const before = await h.rows("objects");
        const items: Item[] = Array.from({ length }, (_, i) => good(i));
        items[length - 1] = bad(length - 1);
        const got = await refusal(
          h.t.action((ctx) =>
            h.objects.uploadLinks(ctx, {
              store: "files",
              owner: "user_1",
              items,
            } as Parameters<Objects["uploadLinks"]>[1]),
          ),
        );
        expect(got, `${length} items`).toEqual(expected);
        expect(await h.rows("objects")).toEqual(before);
        resetAdapters();
      }
    },
  );

  test("with overwrite, a new item's size is checked by its chunk: whether it is new is stored state", async () => {
    const h = fakeSetup(stores);
    const items: Item[] = Array.from({ length: 501 }, (_, i) => good(i));
    items[500] = { ...good(500), size: 11 };
    await expect(
      h.t.action((ctx) =>
        h.objects.uploadLinks(ctx, {
          store: "small",
          owner: "user_1",
          overwrite: true,
          items,
        } as Parameters<Objects["uploadLinks"]>[1]),
      ),
    ).rejects.toMatchObject({ data: { code: "TOO_LARGE" } });
    expect(await h.rows("objects")).toHaveLength(500);
  });

  test("a key already registered in a later chunk is refused by that chunk: earlier chunks stay registered", async () => {
    const h = fakeSetup({ files });
    await h.ready({ key: "k/700", contentType: "text/plain" });
    const items = Array.from({ length: 1001 }, (_, i) => good(i));
    await expect(
      h.t.action((ctx) =>
        h.objects.uploadLinks(ctx, { store: "files", owner: "user_1", items }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
    // The first chunk (k/0 to k/499) committed; the second and third did not.
    const pending = (await h.rows("objects")).filter(
      (r) => r.status === "pending",
    );
    expect(pending).toHaveLength(500);
    expect(new Set(pending.map((r) => r.key))).toEqual(
      new Set(items.slice(0, 500).map((i) => i.key)),
    );
  });
});

describe("a non-finite expiresAt", () => {
  const bad = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  const message = "expiresAt must be a finite time (ms since the epoch), got";
  const refused = async (call: () => Promise<unknown>, value: number) => {
    const result = call();
    await expect(result).rejects.toThrow(`${message} ${value}`);
    await expect(result).rejects.not.toBeInstanceOf(ObjectsError);
  };

  test("createUpload throws a plain Error, from a mutation and from an action (multipart), and registers nothing", async () => {
    const { t, fake, objects, rows } = fakeSetup({ files: minio });
    for (const expiresAt of bad) {
      const input = {
        store: "files",
        owner: "user_1",
        contentType: "image/png",
        expiresAt,
      };
      await refused(
        () => t.run((ctx) => objects.createUpload(ctx, { ...input, size: 5 })),
        expiresAt,
      );
      await refused(
        () =>
          t.action((ctx) =>
            objects.createUpload(ctx, { ...input, size: 200 * MiB }),
          ),
        expiresAt,
      );
    }
    expect(await rows("objects")).toEqual([]);
    expect(fake.uploads.size).toBe(0);
  });

  test("replace throws a plain Error, from a mutation and from an action (multipart), and opens nothing", async () => {
    const { t, fake, objects, row, ready } = fakeSetup({ files: minio });
    const { id } = await ready();
    for (const expiresAt of bad) {
      await refused(
        () =>
          t.run((ctx) =>
            objects.replace(ctx, id, {
              contentType: "image/png",
              size: 5,
              expiresAt,
            }),
          ),
        expiresAt,
      );
      await refused(
        () =>
          t.action((ctx) =>
            objects.replace(ctx, id, {
              contentType: "image/png",
              size: 200 * MiB,
              expiresAt,
            }),
          ),
        expiresAt,
      );
    }
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready" });
    expect(r?.replacing).toBeUndefined();
    expect(fake.uploads.size).toBe(0);
  });
});
