/// <reference types="vite/client" />
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  resetScript,
  script,
  TEST_CREDENTIALS,
} from "../../test/app/script.js";
import { HOUR, minio, NOW, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";
import { type ObjectRef, ObjectsError } from "../shared/types.js";
import { cleanupPool } from "./deletes.js";
import { verifyPool } from "./verify.js";

/** Counts each pool's `deletes.clean` jobs from now on. */
function cleansByPool() {
  const counts = { verify: 0, cleanup: 0 };
  for (const [name, pool] of [
    ["verify", verifyPool],
    ["cleanup", cleanupPool],
  ] as const) {
    const enqueue = pool.enqueueAction.bind(pool);
    vi.spyOn(pool, "enqueueAction").mockImplementation(async (...args) => {
      if (getFunctionName(args[1]) === "deletes:clean") counts[name]++;
      return await enqueue(...args);
    });
  }
  return counts;
}

const outage = () =>
  new ObjectsError("PROVIDER", "InternalError", undefined, {
    providerCode: "InternalError",
    status: 500,
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetAdapters();
});

describe("deletes that ran out of retries", () => {
  test("a delete's hourly retry goes on the cleanup pool, not verify", async () => {
    const { t, fake, objects, row, settle, advance, ready } = setup({
      files: minio,
    });
    const { id } = await ready();
    const counts = cleansByPool();
    fake.fail("delete", 5, outage());
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    // The app's own delete: on verify, as before.
    expect(counts).toEqual({ verify: 1, cleanup: 0 });
    expect((await row(id))?.failure).toMatch(/InternalError/);
    await advance(HOUR);
    expect(counts).toEqual({ verify: 1, cleanup: 1 });
    expect(await row(id)).toMatchObject({ status: "deleted" });
  });

  test("a failed upload whose verification ran out of retries is cleaned up on the cleanup pool", async () => {
    const { t, fake, objects, row, settle, until, create, upload, dues } =
      setup({ files: minio });
    const { id, key } = await create({ size: 5 });
    await upload(key, "hello", "text/html");
    const counts = cleansByPool();
    // The verification can't delete the refused bytes: its retries run out.
    fake.fail("delete", 5, outage());
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect(await row(id)).toMatchObject({ status: "failed" });
    expect(fake.objects.has(key)).toBe(true);
    expect(counts).toEqual({ verify: 0, cleanup: 0 });
    // Housekeeping cleans it up later, off the verify pool.
    const due = (await dues(id))[0] as number;
    await until(due);
    expect(counts).toEqual({ verify: 0, cleanup: 1 });
    expect(fake.objects.has(key)).toBe(false);
  });
});

describe("background cleanups go on the cleanup pool", () => {
  test("a replaced object's previous version is deleted on the cleanup pool", async () => {
    const { t, objects, row, settle, ready, upload } = setup({ files: minio });
    const { id, key } = await ready();
    const counts = cleansByPool();
    const { target } = await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const next = (await row(id))?.replacing as { key: string };
    if (target.kind !== "put") throw new Error("expected a put target");
    await upload(next.key, "new", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect(await row(id)).toMatchObject({ status: "ready", key: next.key });
    expect(key).not.toBe(next.key);
    expect(counts).toEqual({ verify: 0, cleanup: 1 });
  });

  test("a tombstone's late-link stray is deleted on the cleanup pool; the app's delete stays on verify", async () => {
    const { t, fake, objects, settle, advance, ready, upload } = setup({
      files: minio,
    });
    const { id, key } = await ready();
    const counts = cleansByPool();
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(counts).toEqual({ verify: 1, cleanup: 0 });
    // A PUT through the upload link after the delete.
    await upload(key, "late", "image/png");
    await advance(15 * 60_000);
    expect(fake.objects.has(key)).toBe(false);
    expect(counts).toEqual({ verify: 1, cleanup: 1 });
  });

  test("a move's source bytes are deleted on the cleanup pool", async () => {
    const { t, fake, objects, settle, ready } = setup({
      files: minio,
      backup: { ...minio, bucket: "bkt2", keyPrefix: "b/" },
    });
    const { id, key } = await ready();
    const counts = cleansByPool();
    await t.run((ctx) =>
      objects.move(ctx, { from: id, to: { store: "backup" } }),
    );
    await settle();
    expect((await t.run((ctx) => objects.get(ctx, id)))?.store).toBe("backup");
    expect(fake.objects.has(key)).toBe(false);
    expect(counts).toEqual({ verify: 0, cleanup: 1 });
  });
});

describe("delete", () => {
  test("delete → deleting → deleted, with onDeleted once and the object gone", async () => {
    const { t, fake, objects, row, rows, settle, ready, dues } = setup({
      files: {
        ...minio,
        tombstoneRetention: "7d",
        quota: { perOwner: { bytes: 100 } },
      },
    });
    const { id, key } = await ready();
    expect(await rows("usage")).toMatchObject([{ bytes: 5, count: 1 }]);

    await t.run((ctx) => objects.delete(ctx, id));
    expect(await row(id)).toMatchObject({ status: "deleting" });
    expect(fake.objects.has(key)).toBe(true);

    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ status: "deleted", key });
    expect(r?.deletedAt).toEqual(expect.any(Number));
    expect(r?.purgeAt).toBe((r?.deletedAt as number) + 7 * 24 * HOUR);
    expect(await dues(id)).toContain(r?.purgeAt);
    expect(fake.objects.has(key)).toBe(false);
    expect(script.deleted).toEqual([
      { id, store: "files", key, owner: "user_1" },
    ]);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);

    // A second delete of the tombstone does nothing.
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(script.deleted).toHaveLength(1);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
  });

  test("deleteMany takes ids and tenant-scoped keys; unregistered refs are left alone", async () => {
    const { t, fake, objects, row, settle, ready } = setup({
      files: { ...minio, keyPrefix: "p/" },
    });
    const a = await ready({ key: "p/a.png" });
    const b = await ready({ key: "p/b.png", tenant: "org_1" });
    const refs: ObjectRef[] = [
      a.id,
      { store: "files", key: "p/b.png", tenant: "org_1" },
      { store: "files", key: "p/none.png" },
      // Not org_1's tenant: resolves to nothing.
      { store: "files", key: "p/b.png" },
    ];
    await t.run((ctx) => objects.deleteMany(ctx, refs));
    await settle();
    expect(await row(a.id)).toMatchObject({ status: "deleted" });
    expect(await row(b.id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.size).toBe(0);
    expect(script.deleted).toMatchObject([
      { id: a.id },
      { id: b.id, tenant: "org_1" },
    ]);
  });

  test("more than 500 refs in one mutation throw; from an action they are split", async () => {
    const { t, objects } = setup({ files: minio });
    const refs = Array.from({ length: 501 }, (_, i) => ({
      store: "files",
      key: `k${i}`,
    }));
    await expect(t.run((ctx) => objects.deleteMany(ctx, refs))).rejects.toThrow(
      /at most 500/,
    );
    const mutations = await t.action(async (ctx) => {
      const run = vi.spyOn(ctx, "runMutation");
      await objects.deleteMany(ctx, refs);
      return run.mock.calls.length;
    });
    expect(mutations).toBe(2);
  });

  test("a provider delete failing 5 times leaves deleting with the reason, and the 1 h retry then succeeds", async () => {
    const { t, fake, objects, row, settle, advance, ready, dues } = setup({
      files: minio,
    });
    const { id, key } = await ready();
    fake.fail(
      "delete",
      5,
      new ObjectsError(
        "PROVIDER",
        `InternalError: try again (${TEST_CREDENTIALS.secretAccessKey})`,
        undefined,
        { providerCode: "InternalError", status: 500 },
      ),
    );
    const del = vi.spyOn(fake, "delete");
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();

    expect(del).toHaveBeenCalledTimes(5);
    const r = await row(id);
    expect(r).toMatchObject({ status: "deleting" });
    expect(r?.failure).toMatch(/InternalError/);
    expect(r?.failure).not.toContain(TEST_CREDENTIALS.secretAccessKey);
    expect(fake.objects.has(key)).toBe(true);
    const retry = (await dues(id)).find((at) => at > Date.now());
    expect(retry).toBeGreaterThanOrEqual(Date.now() + HOUR - 60_000);
    expect(script.deleted).toEqual([]);

    await advance(HOUR);
    expect(del).toHaveBeenCalledTimes(6);
    const done = await row(id);
    expect(done).toMatchObject({ status: "deleted" });
    expect(done?.failure).toBeUndefined();
    expect(fake.objects.has(key)).toBe(false);
    expect(script.deleted).toHaveLength(1);
  });

  test("deleting a pending upload releases its reservation and runs no hook", async () => {
    const { t, objects, row, rows, settle, create } = setup({
      files: { ...minio, quota: { perOwner: { count: 3 } } },
    });
    const { id } = await create();
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
    expect(script.deleted).toEqual([]);
  });

  test("an upload reported before its delete is not made ready afterwards", async () => {
    const { t, fake, objects, row, settle, create, upload } = setup({
      files: minio,
    });
    const { id, key } = await create();
    await upload(key, "hello", "image/png");
    await t.run(async (ctx) => {
      await objects.completeUpload(ctx, { id });
      await objects.delete(ctx, id);
    });
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
    expect(script.uploaded).toEqual([]);
  });

  test("a PUT that lands after a pending upload's delete is deleted once its link expires", async () => {
    const { t, fake, objects, row, settle, advance, create, upload } = setup({
      files: minio,
    });
    const { id, key } = await create();
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    // The upload link is still valid for its uploadTtl (15 min).
    await upload(key, "late!", "image/png");
    await advance(15 * 60_000);
    expect(fake.objects.has(key)).toBe(false);
    expect((await row(id))?.strays).toBeUndefined();
  });

  test("a PUT through an open replacement's link after the object's delete is deleted once the link expires", async () => {
    const { t, fake, objects, row, settle, advance, ready, upload } = setup({
      files: minio,
    });
    const { id } = await ready();
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const next = ((await row(id))?.replacing as { key?: string } | undefined)
      ?.key as string;
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    await upload(next, "late", "image/png");
    await advance(15 * 60_000);
    expect(fake.objects.size).toBe(0);
  });

  test("a PUT that lands after an object deleted soon after it became ready is deleted once its link expires", async () => {
    const { t, fake, objects, row, settle, advance, ready, upload } = setup({
      files: minio,
    });
    const { id, key } = await ready();
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    await upload(key, "late!", "image/png");
    await advance(15 * 60_000);
    expect(fake.objects.has(key)).toBe(false);
  });

  test("a PUT that lands after a refused upload is cleaned up is deleted once its link expires", async () => {
    const { t, fake, objects, row, settle, advance, create, upload } = setup({
      files: { ...minio, pendingTtl: "5m" },
    });
    const { id, key } = await create();
    await upload(key, "<x>", "text/html");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect(await row(id)).toMatchObject({ status: "failed" });
    await advance(5 * 60_000);
    expect((await row(id))?.purgeAt).toEqual(expect.any(Number));
    await upload(key, "late!", "image/png");
    await advance(10 * 60_000);
    expect(fake.objects.has(key)).toBe(false);
  });

  test("a key whose delete is still owed can't be taken, so the delete never removes a newer owner's bytes", async () => {
    const { t, fake, objects, row, settle, advance, ready, create, upload } =
      setup({ files: minio });
    const { id } = await ready({ key: "a.png" });
    await t.run((ctx) => objects.delete(ctx, id));
    // Deleting: the provider delete is queued, its work loaded later.
    await expect(create({ key: "a.png" })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    // Its upload link is still live: the key is cleaned once more then.
    await expect(create({ key: "a.png" })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });

    await advance(15 * 60_000);
    expect((await row(id))?.strays).toBeUndefined();
    const next = await create({ key: "a.png" });
    await upload("a.png", "mine!", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id: next.id }));
    await settle();
    await advance(24 * HOUR);
    expect(await row(next.id)).toMatchObject({ status: "ready" });
    expect(new TextDecoder().decode(fake.objects.get("a.png")?.body)).toBe(
      "mine!",
    );
  });

  test("deleting an open multipart upload aborts it", async () => {
    const { t, fake, objects, row, settle } = setup({
      files: { ...minio, multipartThreshold: "32 MiB" },
    });
    const { id } = await t.action((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "video/mp4",
        size: 40 * 1024 * 1024,
      }),
    );
    expect(fake.uploads.size).toBe(1);
    const abort = vi.spyOn(fake, "abortMultipart");
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(abort).toHaveBeenCalledTimes(1);
    expect(fake.uploads.size).toBe(0);
    expect(await row(id)).toMatchObject({ status: "deleted" });
  });

  test("a Convex object's file is deleted", async () => {
    const { t, objects, row, settle, inComponent } = setup({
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
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted", key: storageId });
    const files = await inComponent((ctx) =>
      ctx.db.system.query("_storage").collect(),
    );
    expect(files).toEqual([]);
    expect(script.deleted).toMatchObject([{ id, key: storageId }]);
  });
});
