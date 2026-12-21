/// <reference types="vite/client" />
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import { resetScript } from "../../test/app/script.js";
import { createFakeAdapter } from "../providers/fake.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import { resolveTarget } from "../providers/s3/target.js";
import type { ObjectId, RuntimeConfig } from "../shared/types.js";
import { register } from "../test.js";
import { envCredentials, Objects, type ObjectsOptions } from "./index.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");

const credentials = makeFunctionReference<"query">(
  "credentials:get",
) as unknown as ObjectsOptions["credentials"];

const appStorage = Object.fromEntries(
  ["uploadUrl", "fileUrls", "fileMeta", "filePage", "deleteFiles"].map((f) => [
    f,
    makeFunctionReference<"query">(`appStorage:${f}`),
  ]),
) as unknown as NonNullable<ObjectsOptions["appStorage"]>;

const runtimeConfig = (o: Objects) =>
  (o as unknown as { config: () => Promise<RuntimeConfig> }).config();

const minio = {
  provider: "minio" as const,
  endpoint: "http://127.0.0.1:9000",
  bucket: "bkt",
};

beforeEach(() => {
  vi.useFakeTimers();
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetAdapters();
});

function setup(stores: ObjectsOptions["stores"]) {
  const t = convexTest(appSchema, appModules);
  const component = register(t, "objects");
  return {
    t,
    component,
    objects: new Objects(component, { credentials, stores, appStorage }),
  };
}

describe("constructor", () => {
  const make = (stores: ObjectsOptions["stores"]) => () => setup(stores);

  test("rejects an s3 store without a region", () => {
    expect(make({ a: { provider: "s3" } })).toThrow(
      "store a: region is required for provider s3",
    );
    expect(
      make({ a: { provider: "s3", bucket: "b", region: "eu-west-1" } }),
    ).not.toThrow();
  });

  test("rejects a keyPrefix that doesn't end with a slash", () => {
    expect(make({ a: { ...minio, keyPrefix: "u" } })).toThrow(/keyPrefix/);
    expect(make({ a: { ...minio, keyPrefix: "/u/" } })).toThrow(/keyPrefix/);
    expect(make({ a: { ...minio, keyPrefix: "u//" } })).toThrow(/keyPrefix/);
    expect(make({ a: { ...minio, keyPrefix: "u/" } })).not.toThrow();
    expect(make({ a: { ...minio, keyPrefix: "" } })).not.toThrow();
  });

  test("rejects an uploadTtl above the provider's maxLinkTtl", () => {
    expect(make({ a: { ...minio, uploadTtl: "8d" } })).toThrow(
      /store a: uploadTtl of 691200 s is over .*maxLinkTtl/,
    );
    expect(make({ a: { ...minio, uploadTtl: "7d" } })).not.toThrow();
    expect(make({ a: { ...minio, uploadTtl: "soon" } })).toThrow(
      /invalid duration/,
    );
  });

  test("rejects a keyPrefix on a Convex store", () => {
    expect(make({ a: { provider: "convex", keyPrefix: "u/" } })).toThrow(
      /keyPrefix/,
    );
  });

  test("rejects cacheControl where uploads can't carry it", () => {
    expect(
      make({ a: { ...minio, provider: "maxio", cacheControl: "public" } }),
    ).toThrow(/storedHeaders/);
    expect(make({ a: { provider: "convex", cacheControl: "public" } })).toThrow(
      /storedHeaders/,
    );
    expect(make({ a: { ...minio, cacheControl: "public" } })).not.toThrow();
  });

  test("an app store has no key prefix and no stored headers", () => {
    expect(make({ a: { provider: "app", keyPrefix: "u/" } })).toThrow(
      "store a: keyPrefix must be empty for provider app (Convex chooses its own keys)",
    );
    expect(make({ a: { provider: "app", cacheControl: "public" } })).toThrow(
      /storedHeaders/,
    );
  });

  test("an app store needs the appStorage option", () => {
    const noOption = () =>
      new Objects(register(convexTest(appSchema, appModules), "objects"), {
        credentials,
        stores: { a: { provider: "app" } },
      });
    expect(noOption).toThrow(
      "store a: provider app needs the appStorage option (the functions appStorageFunctions() mounts)",
    );
    expect(make({ a: { provider: "app" } })).not.toThrow();
    expect(make({ a: minio })).not.toThrow();
  });

  test("an app store takes no S3 target, so no bucket or endpoint is asked for", () => {
    expect(() =>
      resolveTarget(
        { provider: "app", keyPrefix: "" } as never,
        { accessKeyId: "-", secretAccessKey: "-" },
        "a",
      ),
    ).toThrow("store a: provider app has no S3 target");
  });

  test("rejects other preset rules: endpoint, accountId, capability overrides", () => {
    expect(make({ a: { provider: "minio", bucket: "b" } })).toThrow(
      "store a: endpoint is required for provider minio",
    );
    expect(make({ a: { provider: "r2", bucket: "b" } })).toThrow(
      "store a: accountId is required for provider r2",
    );
    expect(make({ a: { ...minio, capabilities: { list: false } } })).toThrow(
      /only allowed for provider custom/,
    );
    expect(make({ a: { ...minio, maxSize: "2 lots" } })).toThrow(
      /invalid size/,
    );
  });

  test("a store's bucket may come from the credentials (per-tenant buckets)", () => {
    expect(make({ a: { provider: "r2", accountId: "acc" } })).not.toThrow();
  });
});

describe("register and forget", () => {
  test("both reach the component", async () => {
    const { t, objects } = setup({ app: { provider: "app" } });
    await expect(
      t.run((ctx) =>
        objects.register(ctx, {
          store: "app",
          key: "k",
          owner: "o",
          tenant: "t",
          metadata: { a: 1 },
          expiresAt: 5,
        }),
      ),
    ).rejects.toMatchObject({
      data: {
        code: "NOT_FOUND",
        message: "no file with id k in the app's storage",
      },
    });
    await expect(
      t.run((ctx) => objects.forget(ctx, { store: "app", key: "k" })),
    ).rejects.toMatchObject({
      data: { code: "NOT_FOUND", message: "no object registered there" },
    });
  });
});

describe("config", () => {
  test("parses human units and fills the defaults", async () => {
    const { t, objects } = setup({
      files: {
        ...minio,
        maxSize: "2 GB",
        linkTtl: "15m",
        quota: { perOwner: { bytes: "1 GiB", count: 10 } },
      },
      media: { provider: "convex" },
    });
    const config = await t.run(() => runtimeConfig(objects));
    expect(config.stores.files).toEqual({
      ...minio,
      keyPrefix: "",
      maxSize: 2e9,
      linkTtl: 900,
      uploadTtl: 900,
      pendingTtl: 86_400,
      tombstoneRetention: 30 * 86_400,
      multipartThreshold: 100 * 1024 ** 2,
      partSize: 16 * 1024 ** 2,
      streamCopyMax: 1024 ** 3,
      immutable: false,
      quota: { perOwner: { bytes: 1024 ** 3, count: 10 } },
    });
    expect(config.stores.media).toMatchObject({
      provider: "convex",
      keyPrefix: "",
    });
    expect(config.credentialsHandle).toMatch(/credentials:get/);
    expect(config.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("handles ride on app stores only, so an app without one keeps its config", async () => {
    const withApp = setup({ files: minio, app: { provider: "app" } });
    const config = await withApp.t.run(() => runtimeConfig(withApp.objects));
    expect(config.stores.app?.appStorage).toEqual({
      uploadUrl: expect.stringMatching(/appStorage:uploadUrl/),
      fileUrls: expect.stringMatching(/appStorage:fileUrls/),
      fileMeta: expect.stringMatching(/appStorage:fileMeta/),
      filePage: expect.stringMatching(/appStorage:filePage/),
      deleteFiles: expect.stringMatching(/appStorage:deleteFiles/),
    });
    expect(config.stores.files).not.toHaveProperty("appStorage");
    // The same declaration without the option (nothing needs it) hashes alike.
    const t = convexTest(appSchema, appModules);
    const plain = new Objects(register(t, "objects"), {
      credentials,
      stores: { files: minio },
    });
    const bare = setup({ files: minio });
    expect((await t.run(() => runtimeConfig(plain))).hash).toBe(
      (await bare.t.run(() => runtimeConfig(bare.objects))).hash,
    );
  });

  test("the hash depends on the content, not the key order", async () => {
    const a = setup({ files: { ...minio, linkTtl: "1h", maxSize: 10 } });
    const b = setup({
      files: {
        maxSize: 10,
        linkTtl: 3600,
        bucket: "bkt",
        endpoint: minio.endpoint,
        provider: "minio",
      },
    });
    const c = setup({ files: { ...minio, maxSize: 11 } });
    const hash = async (s: ReturnType<typeof setup>) =>
      (await s.t.run(() => runtimeConfig(s.objects))).hash;
    expect(await hash(a)).toBe(await hash(b));
    expect(await hash(a)).not.toBe(await hash(c));
  });

  test("a config row is written only for a new hash; a known one is touched to be the newest", async () => {
    registerAdapter("s3", createFakeAdapter());
    const t = convexTest(appSchema, appModules);
    const component = register(t, "objects");
    const one = new Objects(component, {
      credentials,
      stores: { files: minio },
    });
    const two = new Objects(component, {
      credentials,
      stores: { files: { ...minio, maxSize: "1 MB" } },
    });
    const upload = (o: Objects) =>
      t.run((ctx) =>
        o.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "text/plain",
          size: 1,
        }),
      );
    const configs = () =>
      (
        t as unknown as {
          runInComponent<T>(
            p: string,
            fn: (ctx: {
              db: { query(t: string): { collect(): Promise<T> } };
            }) => Promise<T>,
          ): Promise<T>;
        }
      ).runInComponent("objects", (ctx) =>
        ctx.db.query("config").collect(),
      ) as Promise<{ hash: string; updatedAt: number }[]>;
    const hashOne = (await t.run(() => runtimeConfig(one))).hash;
    const hashTwo = (await t.run(() => runtimeConfig(two))).hash;

    await upload(one);
    await upload(one);
    expect((await configs()).map((c) => c.hash)).toEqual([hashOne]);

    vi.advanceTimersByTime(1000);
    await upload(two);
    expect((await configs()).map((c) => c.hash)).toEqual([hashOne, hashTwo]);

    vi.advanceTimersByTime(1000);
    await upload(one);
    const rows = await configs();
    expect(rows).toHaveLength(2);
    const newest = rows.reduce((a, b) => (a.updatedAt > b.updatedAt ? a : b));
    expect(newest.hash).toBe(hashOne);
    // Each row's sweep stays scheduled a day ahead; nothing else is running.
    await t.finishInProgressScheduledFunctions();
  });
});

describe("reads", () => {
  test("get and getByKey return the row, null for an unregistered key, and never a link", async () => {
    registerAdapter("s3", createFakeAdapter());
    const { t, objects } = setup({ files: { ...minio, keyPrefix: "u/" } });
    const { id } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "alice",
        tenant: "org_1",
        contentType: "text/plain",
        size: 3,
        key: "u/a.txt",
        metadata: { title: "A" },
      }),
    );
    expect(
      await t.run((ctx) => objects.getByKey(ctx, "files", "u/missing.txt")),
    ).toBeNull();
    expect(
      await t.run((ctx) => objects.get(ctx, "not-an-id" as ObjectId)),
    ).toBeNull();
    const byKey = await t.run((ctx) =>
      objects.getByKey(ctx, "files", "u/a.txt", "org_1"),
    );
    const byId = await t.run((ctx) => objects.get(ctx, id));
    expect(byKey).toEqual(byId);
    expect(byKey).toEqual({
      id,
      store: "files",
      key: "u/a.txt",
      tenant: "org_1",
      owner: "alice",
      status: "pending",
      declaredSize: 3,
      contentType: "text/plain",
      metadata: { title: "A" },
      origin: "upload",
      createdAt: expect.any(Number),
    });
    expect(JSON.stringify(byKey)).not.toMatch(/fake:|https?:/);
  });

  test("reads by key are tenant-scoped; KEY_TAKEN stays global", async () => {
    registerAdapter("s3", createFakeAdapter());
    const { t, objects } = setup({ files: minio });
    const create = (tenant?: string) =>
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "o",
          contentType: "text/plain",
          size: 1,
          key: "shared/a.txt",
          ...(tenant === undefined ? {} : { tenant }),
        }),
      );
    const { id: idB } = await create("B");
    const read = (tenant?: string) =>
      t.run((ctx) => objects.getByKey(ctx, "files", "shared/a.txt", tenant));
    const readRef = (tenant?: string) =>
      t.run((ctx) =>
        objects.get(ctx, {
          store: "files",
          key: "shared/a.txt",
          ...(tenant === undefined ? {} : { tenant }),
        }),
      );
    expect(await read("B")).toMatchObject({ id: idB, tenant: "B" });
    expect(await readRef("B")).toMatchObject({ id: idB, tenant: "B" });
    // Tenant A doesn't see tenant B's row at the same key.
    expect(await read("A")).toBeNull();
    expect(await readRef("A")).toBeNull();
    // A tenantless ref doesn't see a tenant's row.
    expect(await read()).toBeNull();
    expect(await readRef()).toBeNull();
    // In a shared bucket one key is one physical object: A can't take it.
    await expect(create("A")).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    await expect(create()).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
  });

  test("a tenantless ref sees only tenantless rows", async () => {
    registerAdapter("s3", createFakeAdapter());
    const { t, objects } = setup({ files: minio });
    const { id } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "text/plain",
        size: 1,
        key: "a.txt",
      }),
    );
    expect(
      await t.run((ctx) => objects.getByKey(ctx, "files", "a.txt")),
    ).toMatchObject({ id });
    expect(
      await t.run((ctx) => objects.getByKey(ctx, "files", "a.txt", "A")),
    ).toBeNull();
  });

  test("list pages an owner's objects, optionally in one store", async () => {
    registerAdapter("s3", createFakeAdapter());
    const { t, objects } = setup({ a: minio, b: minio });
    for (const store of ["a", "a", "b"]) {
      await t.run((ctx) =>
        objects.createUpload(ctx, {
          store,
          owner: "alice",
          contentType: "text/plain",
          size: 1,
        }),
      );
    }
    await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "a",
        owner: "bob",
        contentType: "text/plain",
        size: 1,
      }),
    );
    const all = await t.run((ctx) =>
      objects.list(ctx, {
        owner: "alice",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(all.page).toHaveLength(3);
    expect(all.isDone).toBe(true);
    const inB = await t.run((ctx) =>
      objects.list(ctx, {
        owner: "alice",
        store: "b",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(inB.page.map((o) => o.store)).toEqual(["b"]);
    const tenant = await t.run((ctx) =>
      objects.list(ctx, {
        owner: "alice",
        tenant: "org_1",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(tenant.page).toEqual([]);
  });
});

describe("uploadLinks from an action", () => {
  test("1 200 items make 3 mutations", async () => {
    registerAdapter("s3", createFakeAdapter());
    const { t, objects } = setup({ parts: minio });
    const items = Array.from({ length: 1200 }, (_, i) => ({
      key: `k/${i}`,
      contentType: "application/octet-stream",
      size: 1,
    }));
    const { calls, ids, targets } = await t.action(async (ctx) => {
      const spy = vi.spyOn(ctx, "runMutation");
      const r = await objects.uploadLinks(ctx, {
        store: "parts",
        owner: "w",
        items,
      });
      return { calls: spy.mock.calls.length, ...r };
    });
    expect(calls).toBe(3);
    expect(ids).toHaveLength(1200);
    expect(new Set(ids).size).toBe(1200);
    expect(targets).toHaveLength(1200);
  }, 20_000);

  test("a refusal the store's declaration decides, in the last chunk, sends no mutation", async () => {
    registerAdapter("s3", createFakeAdapter());
    const { t, objects } = setup({ parts: { ...minio, maxSize: 10 } });
    const items = Array.from({ length: 1200 }, (_, i) => ({
      key: `k/${i}`,
      contentType: "application/octet-stream",
      size: i === 1100 ? 11 : 1,
    }));
    const { calls, error } = await t.action(async (ctx) => {
      const spy = vi.spyOn(ctx, "runMutation");
      const error = await objects
        .uploadLinks(ctx, { store: "parts", owner: "w", items })
        .then(
          () => null,
          (e: Error) => e.message,
        );
      return { calls: spy.mock.calls.length, error };
    });
    expect(error).toContain('11 bytes is over store "parts"\'s limit of 10');
    expect(calls).toBe(0);
  });
});

describe("envCredentials", () => {
  const handler = envCredentials({
    files: {
      accessKeyId: "FILES_KEY_ID",
      secretAccessKey: "FILES_SECRET",
      bucket: "FILES_BUCKET",
    },
  });

  test("reads the named env vars", async () => {
    vi.stubEnv("FILES_KEY_ID", "AKIA1");
    vi.stubEnv("FILES_SECRET", "s3cr3t");
    vi.stubEnv("FILES_BUCKET", "my-bucket");
    expect(
      await handler({}, { store: "files", tenant: null, purpose: "upload" }),
    ).toEqual({
      accessKeyId: "AKIA1",
      secretAccessKey: "s3cr3t",
      bucket: "my-bucket",
    });
  });

  test("an unknown store gets null; a missing var throws naming the var, not a value", async () => {
    expect(
      await handler({}, { store: "other", tenant: null, purpose: "upload" }),
    ).toBeNull();
    vi.stubEnv("FILES_KEY_ID", "AKIA1");
    await expect(
      handler({}, { store: "files", tenant: null, purpose: "upload" }),
    ).rejects.toThrow("environment variable FILES_SECRET is not set");
  });
});
