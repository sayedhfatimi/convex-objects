/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { minio, NOW, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";
import { ObjectsError } from "../shared/types.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  resetAdapters();
});

describe("updateMetadata", () => {
  test("replaces the metadata in the register only", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id } = await ready({ metadata: { a: 1 } });
    const copy = vi.spyOn(fake, "copy");
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { metadata: { b: "two" } }),
    );
    await settle();
    expect(await row(id)).toMatchObject({ metadata: { b: "two" } });
    expect(copy).not.toHaveBeenCalled();
  });

  test("a new content type is written by a self-copy, then recorded", async () => {
    const { t, fake, objects, row, settle, ready } = setup({
      files: { ...minio, cacheControl: "private, max-age=60" },
    });
    const { id, key } = await ready({ contentType: "image/png" });
    const copy = vi.spyOn(fake, "copy");
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    // Until the copy succeeds, the row keeps the type the provider serves.
    expect(await row(id)).toMatchObject({ contentType: "image/png" });
    await settle();
    expect(copy).toHaveBeenCalledWith(expect.anything(), key, key, {
      contentType: "image/webp",
      cacheControl: "private, max-age=60",
    });
    expect(fake.objects.get(key)?.contentType).toBe("image/webp");
    expect(await row(id)).toMatchObject({
      status: "ready",
      contentType: "image/webp",
      etag: fake.objects.get(key)?.etag,
    });
  });

  test("a self-copy that finds the row's version changed meanwhile records nothing", async () => {
    const { t, fake, objects, row, settle, ready, inComponent } = setup({
      files: minio,
    });
    const { id, key } = await ready({ contentType: "image/png" });
    const copy = fake.copy.bind(fake);
    // While the copy runs, the row moves on to another version of the key
    // (a replace verified in between).
    vi.spyOn(fake, "copy").mockImplementationOnce(async (...args) => {
      const result = await copy(...args);
      await inComponent((ctx) => ctx.db.patch(id, { etag: '"another"' }));
      return result;
    });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    await settle();
    expect(fake.objects.get(key)?.contentType).toBe("image/webp");
    expect(await row(id)).toMatchObject({
      status: "ready",
      contentType: "image/png",
      etag: '"another"',
    });
  });

  test("a self-copy that runs out of retries records why and keeps the type", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id } = await ready({ contentType: "image/png" });
    fake.fail(
      "copy",
      5,
      new ObjectsError("PROVIDER", "InternalError", undefined, { status: 500 }),
    );
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready", contentType: "image/png" });
    expect(r?.failure).toMatch(/content type change failed: InternalError/);
  });

  test("a type change is refused on immutable stores, Convex storage and types the store refuses", async () => {
    const { t, objects, ready } = setup({
      locked: { ...minio, immutable: true },
      pics: { ...minio, keyPrefix: "p/", accept: ["image/*"] },
      media: { provider: "convex" },
    });
    const locked = await ready({ store: "locked" });
    const pics = await ready({ store: "pics" });
    const retype = (id: string, contentType: string) =>
      t.run((ctx) => objects.updateMetadata(ctx, id as never, { contentType }));
    await expect(retype(locked.id, "image/webp")).rejects.toMatchObject({
      data: { code: "IMMUTABLE" },
    });
    await expect(retype(pics.id, "text/html")).rejects.toMatchObject({
      data: { code: "TYPE_REFUSED" },
    });

    const { id } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "media",
        owner: "o",
        contentType: "image/png",
        size: 1,
      }),
    );
    await expect(retype(id, "image/webp")).rejects.toMatchObject({
      data: { code: "NOT_READY" },
    });
  });

  test("Convex storage can't change a type (CAPABILITY serverSideCopy)", async () => {
    const { t, objects, settle, inComponent } = setup({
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
    await settle();
    await expect(
      t.run((ctx) =>
        objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
      ),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "serverSideCopy" },
    });
  });
});
