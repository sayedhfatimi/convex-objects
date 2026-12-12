/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, minio, NOW, setup } from "../../test/harness.js";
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

describe("a type change in progress", () => {
  const inProgress = { data: { code: "NOT_READY" } };
  const message = /content type change is in progress/;

  test("a second type change while one is queued is refused, and the first one wins", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id, key } = await ready({ contentType: "image/png" });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    const second = t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/gif" }),
    );
    await expect(second).rejects.toMatchObject(inProgress);
    await expect(second).rejects.toThrow(message);
    // Going back to the type the row shows now is a second change too.
    await expect(
      t.run((ctx) =>
        objects.updateMetadata(ctx, id, { contentType: "image/png" }),
      ),
    ).rejects.toMatchObject(inProgress);
    await settle();
    expect(fake.objects.get(key)?.contentType).toBe("image/webp");
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready", contentType: "image/webp" });
    expect(r?.retyping).toBeUndefined();
    expect(r?.failure).toBeUndefined();
  });

  test("metadata, and the type already on its way, can still be set while it is queued", async () => {
    const { t, objects, row, settle, ready } = setup({ files: minio });
    const { id } = await ready({ contentType: "image/png" });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, {
        metadata: { b: 2 },
        contentType: "image/webp",
      }),
    );
    expect(await row(id)).toMatchObject({
      metadata: { b: 2 },
      contentType: "image/png",
    });
    await settle();
    expect(await row(id)).toMatchObject({
      metadata: { b: 2 },
      contentType: "image/webp",
    });
  });

  test("once the change succeeds or fails, another one may start", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id, key } = await ready({ contentType: "image/png" });
    const retype = (contentType: string) =>
      t.run((ctx) => objects.updateMetadata(ctx, id, { contentType }));
    await retype("image/webp");
    await settle();
    await retype("image/gif");
    await settle();
    expect(await row(id)).toMatchObject({ contentType: "image/gif" });

    fake.fail(
      "copy",
      5,
      new ObjectsError("PROVIDER", "InternalError", undefined, { status: 500 }),
    );
    await retype("image/avif");
    await settle();
    expect((await row(id))?.failure).toMatch(/content type change failed/);
    await retype("image/jpeg");
    await settle();
    expect(fake.objects.get(key)?.contentType).toBe("image/jpeg");
    const r = await row(id);
    expect(r).toMatchObject({ contentType: "image/jpeg" });
    expect(r?.retyping).toBeUndefined();
  });

  test("a replace or a put to the key waits for the change to finish", async () => {
    const { t, objects, row, settle, ready } = setup({ files: minio });
    const { id, key } = await ready({
      contentType: "application/json",
      key: "ctl/state.json",
    });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "text/plain" }),
    );
    const replace = t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "text/plain", size: 3 }),
    );
    await expect(replace).rejects.toMatchObject(inProgress);
    await expect(replace).rejects.toThrow(message);
    await expect(
      t.action((ctx) =>
        objects.put(ctx, {
          store: "files",
          owner: "user_1",
          key,
          body: "{}",
          contentType: "application/json",
        }),
      ),
    ).rejects.toThrow(message);
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ contentType: "text/plain" });
    expect(r?.replacing).toBeUndefined();
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "text/plain", size: 3 }),
    );
    expect((await row(id))?.replacing).toBeDefined();
  });

  test("a copy that begins while the change is queued fails its item", async () => {
    const { t, fake, objects, rows, settle, ready } = setup({
      files: minio,
      backup: { ...minio, bucket: "bkt2", keyPrefix: "b/" },
    });
    const { id } = await ready({ contentType: "image/png" });
    // The change waits on a retry while the copy begins.
    fake.fail(
      "copy",
      1,
      new ObjectsError("PROVIDER", "InternalError", undefined, { status: 500 }),
    );
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    const jobId = await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "backup" } }),
    );
    await settle();
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "failed",
    });
    expect(await rows("jobItems")).toMatchObject([
      { status: "failed", error: expect.stringMatching(message) },
    ]);
  });

  test("a delete while the change is queued leaves no marker or failure", async () => {
    const { t, objects, row, settle, ready } = setup({ files: minio });
    const { id } = await ready({ contentType: "image/png" });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ status: "deleted" });
    expect(r?.retyping).toBeUndefined();
    expect(r?.failure).toBeUndefined();
  });
});

describe("updateMetadata expiresAt", () => {
  test("sets an expiry on an object that had none: deleted at it", async () => {
    const { t, fake, objects, row, until, ready } = setup({ files: minio });
    const { id, key } = await ready();
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { expiresAt: NOW + HOUR }),
    );
    expect(await row(id)).toMatchObject({
      status: "ready",
      expiresAt: NOW + HOUR,
    });
    await until(NOW + HOUR - 60_000);
    expect(await row(id)).toMatchObject({ status: "ready" });
    await until(NOW + HOUR);
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
    expect(script.deleted).toMatchObject([{ id, key }]);
  });

  test("null clears an expiry: the object outlives its old time", async () => {
    const { t, objects, row, until, ready } = setup({ files: minio });
    const { id } = await ready({ expiresAt: NOW + HOUR });
    await t.run((ctx) => objects.updateMetadata(ctx, id, { expiresAt: null }));
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready" });
    expect(r?.expiresAt).toBeUndefined();
    await until(NOW + 3 * HOUR);
    expect(await row(id)).toMatchObject({ status: "ready" });
  });

  test("moves an expiry earlier", async () => {
    const { t, fake, objects, row, until, ready } = setup({ files: minio });
    const { id, key } = await ready({ expiresAt: NOW + 3 * HOUR });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { expiresAt: NOW + HOUR }),
    );
    await until(NOW + HOUR);
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
    expect(script.deleted).toMatchObject([{ id, key }]);
  });

  test("the same expiry again schedules nothing more", async () => {
    const { t, objects, dues, ready } = setup({ files: minio });
    const { id } = await ready({ expiresAt: NOW + HOUR });
    const before = await dues(id);
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { expiresAt: NOW + HOUR }),
    );
    expect(await dues(id)).toEqual(before);
  });

  test("moves an expiry later: the old time finds the new one and does nothing", async () => {
    const { t, objects, row, until, ready } = setup({ files: minio });
    const { id } = await ready({ expiresAt: NOW + HOUR });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { expiresAt: NOW + 3 * HOUR }),
    );
    await until(NOW + 2 * HOUR);
    expect(await row(id)).toMatchObject({ status: "ready" });
    await until(NOW + 3 * HOUR);
    expect(await row(id)).toMatchObject({ status: "deleted" });
  });

  test("a time already past deletes the object at once", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id, key } = await ready();
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { expiresAt: NOW - HOUR }),
    );
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
    expect(script.deleted).toMatchObject([{ id, key }]);
  });

  test("a time already past with a new type: no type copy races the delete", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id, key } = await ready();
    const copy = vi.spyOn(fake, "copy");
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, {
        contentType: "image/webp",
        expiresAt: NOW - HOUR,
      }),
    );
    await settle();
    expect(copy).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
  });

  test("a non-ready object is refused NOT_READY", async () => {
    const { t, objects, row, create } = setup({ files: minio });
    const { id } = await create();
    await expect(
      t.run((ctx) =>
        objects.updateMetadata(ctx, id, { expiresAt: NOW + HOUR }),
      ),
    ).rejects.toMatchObject({ data: { code: "NOT_READY" } });
    expect((await row(id))?.expiresAt).toBeUndefined();
  });

  test("allowed on an immutable store: deleted at it, its key still taken", async () => {
    const { t, objects, row, until, ready, create } = setup({
      files: { ...minio, immutable: true },
    });
    const { id } = await ready({ key: "a.png" });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { expiresAt: NOW + HOUR }),
    );
    await until(NOW + HOUR);
    expect(await row(id)).toMatchObject({ status: "deleted" });
    await expect(create({ key: "a.png" })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
  });

  test("combined with metadata in one call", async () => {
    const { t, objects, row, ready } = setup({ files: minio });
    const { id } = await ready({ metadata: { a: 1 } });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, {
        metadata: { b: 2 },
        expiresAt: NOW + HOUR,
      }),
    );
    expect(await row(id)).toMatchObject({
      metadata: { b: 2 },
      expiresAt: NOW + HOUR,
    });
  });

  test("a time that is not finite throws a plain Error", async () => {
    const { t, objects, row, ready } = setup({ files: minio });
    const { id } = await ready();
    for (const expiresAt of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const call = t.run((ctx) =>
        objects.updateMetadata(ctx, id, { expiresAt }),
      );
      await expect(call).rejects.toThrow("expiresAt must be a finite time");
      await expect(call).rejects.not.toBeInstanceOf(ObjectsError);
    }
    expect((await row(id))?.expiresAt).toBeUndefined();
  });
});
