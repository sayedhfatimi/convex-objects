/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { minio, NOW, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";
import type { ObjectId } from "../shared/types.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  resetAdapters();
});

describe("declaredSize", () => {
  test("a pending object shows the size it was registered with, and no size", async () => {
    const { t, objects, create } = setup({ files: minio });
    const { id } = await create({ size: 10 });
    const info = await t.run((ctx) => objects.get(ctx, id));
    expect(info).toMatchObject({ status: "pending", declaredSize: 10 });
    expect(info?.size).toBeUndefined();
    const page = await t.run((ctx) =>
      objects.list(ctx, {
        owner: "user_1",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(page.page).toEqual([info]);
  });

  test("once verified it shows the real size, and no declaredSize", async () => {
    const { t, objects, create, upload, settle } = setup({ files: minio });
    const { id, key } = await create({ size: 5 });
    await upload(key, "hello", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    const info = await t.run((ctx) => objects.get(ctx, id));
    expect(info).toMatchObject({ status: "ready", size: 5 });
    expect(info?.declaredSize).toBeUndefined();
  });

  test("a failed or deleted object shows no declaredSize", async () => {
    const { t, objects, create, upload, settle, ready } = setup({
      files: minio,
    });
    const failed = await create({ size: 5 });
    await upload(failed.key, "hello", "text/html");
    await t.run((ctx) => objects.completeUpload(ctx, { id: failed.id }));
    await settle();
    const deleted = await ready();
    await t.run((ctx) => objects.delete(ctx, deleted.id));
    await settle();
    for (const id of [failed.id, deleted.id]) {
      const info = await t.run((ctx) => objects.get(ctx, id));
      expect(info?.status).toMatch(/failed|deleted/);
      expect(info?.declaredSize).toBeUndefined();
    }
  });

  test("an uploadLinks item given no size has none", async () => {
    const { t, objects } = setup({ files: { ...minio, keyPrefix: "p/" } });
    const { ids } = await t.run((ctx) =>
      objects.uploadLinks(ctx, {
        store: "files",
        owner: "worker",
        items: [
          { key: "p/a.bin", contentType: "application/octet-stream" },
          { key: "p/b.bin", contentType: "application/octet-stream", size: 7 },
        ],
      }),
    );
    const [a, b] = await Promise.all(
      ids.map((id) => t.run((ctx) => objects.get(ctx, id as ObjectId))),
    );
    expect(a?.status).toBe("pending");
    expect(a?.declaredSize).toBeUndefined();
    expect(b).toMatchObject({ status: "pending", declaredSize: 7 });
  });
});
