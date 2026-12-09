/// <reference types="vite/client" />
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import { resetScript, script } from "../../test/app/script.js";
import { Objects, type ObjectsOptions } from "../client/index.js";
import { createFakeAdapter } from "../providers/fake.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import type { ObjectId } from "../shared/types.js";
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
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(target.headers).toMatchObject({
      "content-type": "image/png",
      "cache-control": "private",
    });
    expect(target.expiresAt).toBe(NOW + 3600 * 1000);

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
    await t.finishAllScheduledFunctions(vi.runAllTimers);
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
