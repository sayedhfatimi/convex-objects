/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { minio, NOW, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  resetAdapters();
});

const both = {
  ...minio,
  quota: {
    perOwner: { bytes: "1 KB", count: 5 },
    perTenant: { bytes: 2000, count: 10 },
  },
};
const ownerLimits = { bytes: 1000, count: 5 };
const tenantLimits = { bytes: 2000, count: 10 };
const zero = (limits: object) => ({ bytes: 0, count: 0, limits });

describe("usage", () => {
  test("a fresh owner reads zeros, with the store's parsed limits", async () => {
    const { t, objects } = setup({ files: both });
    expect(
      await t.run((ctx) =>
        objects.usage(ctx, { store: "files", owner: "user_1" }),
      ),
    ).toEqual({ owner: zero(ownerLimits), tenant: zero(tenantLimits) });
  });

  test("a pending upload counts at its declared size, then its real size, then nothing once deleted", async () => {
    const { t, objects, create, upload, settle } = setup({ files: both });
    const read = () =>
      t.run((ctx) => objects.usage(ctx, { store: "files", owner: "user_1" }));
    const { id, key } = await create({ size: 10 });
    expect(await read()).toEqual({
      owner: { bytes: 10, count: 1, limits: ownerLimits },
      tenant: { bytes: 10, count: 1, limits: tenantLimits },
    });
    await upload(key, "hello", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect(await read()).toMatchObject({
      owner: { bytes: 5, count: 1 },
      tenant: { bytes: 5, count: 1 },
    });
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(await read()).toEqual({
      owner: zero(ownerLimits),
      tenant: zero(tenantLimits),
    });
  });

  test("a failed upload releases what it reserved", async () => {
    const { t, objects, create, upload, settle } = setup({ files: both });
    const { id, key } = await create({ size: 5 });
    await upload(key, "hello", "text/html");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect((await t.run((ctx) => objects.get(ctx, id)))?.status).toBe("failed");
    expect(
      await t.run((ctx) =>
        objects.usage(ctx, { store: "files", owner: "user_1" }),
      ),
    ).toEqual({ owner: zero(ownerLimits), tenant: zero(tenantLimits) });
  });

  test("owners in one tenant share its total, not each other's; other tenants and no tenant are apart", async () => {
    const { t, objects, create } = setup({ files: both });
    await create({ owner: "a", tenant: "t1", size: 10 });
    await create({ owner: "b", tenant: "t1", size: 20 });
    await create({ owner: "a", size: 40 });
    const read = (owner: string, tenant?: string) =>
      t.run((ctx) =>
        objects.usage(ctx, {
          store: "files",
          owner,
          ...(tenant === undefined ? {} : { tenant }),
        }),
      );
    expect(await read("a", "t1")).toMatchObject({
      owner: { bytes: 10, count: 1 },
      tenant: { bytes: 30, count: 2 },
    });
    expect(await read("b", "t1")).toMatchObject({
      owner: { bytes: 20, count: 1 },
      tenant: { bytes: 30, count: 2 },
    });
    expect(await read("a", "t2")).toMatchObject({
      owner: { bytes: 0, count: 0 },
      tenant: { bytes: 0, count: 0 },
    });
    // No tenant: the counters every tenantless object shares.
    expect(await read("a")).toMatchObject({
      owner: { bytes: 40, count: 1 },
      tenant: { bytes: 40, count: 1 },
    });
  });

  test("only the scopes the store declares are reported; no quota is null", async () => {
    const { t, objects } = setup({
      own: { ...minio, keyPrefix: "o/", quota: { perOwner: { count: 3 } } },
      ten: { ...minio, keyPrefix: "t/", quota: { perTenant: { bytes: 99 } } },
      none: { ...minio, keyPrefix: "n/" },
      empty: { ...minio, keyPrefix: "e/", quota: {} },
    });
    const read = (store: string) =>
      t.run((ctx) => objects.usage(ctx, { store, owner: "u" }));
    expect(await read("own")).toEqual({ owner: zero({ count: 3 }) });
    expect(await read("ten")).toEqual({ tenant: zero({ bytes: 99 }) });
    expect(await read("none")).toBeNull();
    expect(await read("empty")).toBeNull();
  });

  test("an unknown store is NOT_FOUND", async () => {
    const { t, objects } = setup({ files: both });
    const read = t.run((ctx) =>
      objects.usage(ctx, { store: "nope", owner: "u" }),
    );
    await expect(read).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
    await expect(read).rejects.toThrow('unknown store "nope"');
  });
});
