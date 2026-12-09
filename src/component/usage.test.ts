/// <reference types="vite/client" />
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import { resetScript } from "../../test/app/script.js";
import { Objects, type ObjectsOptions } from "../client/index.js";
import { createFakeAdapter } from "../providers/fake.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import type { StoreConfig } from "../shared/types.js";
import { register } from "../test.js";
import type { NamedStore } from "./config.js";
import schema from "./schema.js";
import { adjust, reserve } from "./usage.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");
const modules = import.meta.glob("./**/*.ts");

const credentials = makeFunctionReference<"query">(
  "credentials:get",
) as unknown as ObjectsOptions["credentials"];

const minio = {
  provider: "minio" as const,
  endpoint: "http://127.0.0.1:9000",
  bucket: "bkt",
};

beforeEach(() => {
  vi.useFakeTimers();
  resetScript();
  registerAdapter("s3", createFakeAdapter());
});
afterEach(() => {
  vi.useRealTimers();
  resetAdapters();
});

type Usage = {
  scope: string;
  tenant?: string;
  owner?: string;
  bytes: number;
  count: number;
};

/** A store as the component sees it; only `name` and `config.quota` matter here. */
const named = (quota?: StoreConfig["quota"]): NamedStore =>
  ({
    name: "files",
    config: { ...minio, quota } as unknown as StoreConfig,
  }) as NamedStore;

describe("quota through createUpload", () => {
  test("a per-owner quota of 2 objects refuses the third while two are pending", async () => {
    const t = convexTest(appSchema, appModules);
    const component = register(t, "objects");
    const objects = new Objects(component, {
      credentials,
      stores: { files: { ...minio, quota: { perOwner: { count: 2 } } } },
    });
    const create = (owner: string) =>
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner,
          contentType: "text/plain",
          size: 10,
        }),
      );
    await create("alice");
    await create("alice");
    await expect(create("alice")).rejects.toMatchObject({
      data: { code: "QUOTA" },
    });
    await expect(create("bob")).resolves.toMatchObject({
      target: { kind: "put" },
    });
  });

  test("a store without a quota never writes usage", async () => {
    const t = convexTest(appSchema, appModules);
    const component = register(t, "objects");
    const objects = new Objects(component, {
      credentials,
      stores: { files: minio },
    });
    await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "alice",
        contentType: "text/plain",
        size: 10,
      }),
    );
    const usage = await (
      t as unknown as {
        runInComponent<T>(
          path: string,
          fn: (ctx: {
            db: { query(t: string): { collect(): Promise<T> } };
          }) => Promise<T>,
        ): Promise<T>;
      }
    ).runInComponent("objects", (ctx) => ctx.db.query("usage").collect());
    expect(usage).toEqual([]);
  });
});

describe("reserve and adjust", () => {
  const read = (t: ReturnType<typeof convexTest>) =>
    t.run(async (ctx) =>
      ((await ctx.db.query("usage").collect()) as Usage[]).map(
        ({ scope, tenant, owner, bytes, count }) => ({
          scope,
          tenant,
          owner,
          bytes,
          count,
        }),
      ),
    );

  test("bytes are counted per owner and per tenant; going over throws and writes nothing", async () => {
    const t = convexTest(schema, modules);
    const store = named({
      perOwner: { bytes: 100 },
      perTenant: { bytes: 150, count: 3 },
    });
    await t.run((ctx) => reserve(ctx, store, "org_1", "alice", 60));
    await t.run((ctx) => reserve(ctx, store, "org_1", "bob", 60));
    await expect(
      t.run((ctx) => reserve(ctx, store, "org_1", "alice", 50)),
    ).rejects.toMatchObject({ data: { code: "QUOTA" } });
    await expect(
      t.run((ctx) => reserve(ctx, store, "org_1", "bob", 31)),
    ).rejects.toMatchObject({ data: { code: "QUOTA" } });
    expect(await read(t)).toEqual(
      expect.arrayContaining([
        {
          scope: "owner",
          tenant: "org_1",
          owner: "alice",
          bytes: 60,
          count: 1,
        },
        { scope: "owner", tenant: "org_1", owner: "bob", bytes: 60, count: 1 },
        {
          scope: "tenant",
          tenant: "org_1",
          owner: undefined,
          bytes: 120,
          count: 2,
        },
      ]),
    );
    expect(await read(t)).toHaveLength(3);
  });

  test("adjust moves totals to the real size and releases, never below zero", async () => {
    const t = convexTest(schema, modules);
    const store = named({ perOwner: { bytes: 100, count: 5 } });
    await t.run((ctx) => reserve(ctx, store, undefined, "alice", 40, 2));
    await t.run((ctx) =>
      adjust(ctx, store, undefined, "alice", { bytes: -15 }),
    );
    expect(await read(t)).toEqual([
      {
        scope: "owner",
        tenant: undefined,
        owner: "alice",
        bytes: 25,
        count: 2,
      },
    ]);
    await t.run((ctx) =>
      adjust(ctx, store, undefined, "alice", { bytes: -100, count: -3 }),
    );
    expect(await read(t)).toEqual([
      { scope: "owner", tenant: undefined, owner: "alice", bytes: 0, count: 0 },
    ]);
  });

  test("a store without a quota is never touched", async () => {
    const t = convexTest(schema, modules);
    const store = named();
    await t.run((ctx) => reserve(ctx, store, undefined, "alice", 1e12, 1e6));
    await t.run((ctx) => adjust(ctx, store, undefined, "alice", { bytes: 5 }));
    expect(await read(t)).toEqual([]);
  });
});
