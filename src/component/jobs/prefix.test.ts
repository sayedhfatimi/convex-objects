/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../../test/app/script.js";
import { HOUR, minio, NOW, type Row, setup } from "../../../test/harness.js";
import { resetAdapters } from "../../providers/registry.js";
import { ObjectsError } from "../../shared/types.js";
import { cleanupPool } from "../deletes.js";
import { registerPage } from "./jobs.js";
import { MAX_CLEANS } from "./prefix.js";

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

type Insert = {
  db: { insert(table: string, doc: Record<string, unknown>): Promise<string> };
};

/**
 * Registers `n` ready objects under `prefix` straight into the register,
 * their bytes in the fake. With `hooks: false` the rows are created under a
 * copy of the config without hooks, so their deletes queue no `onDeleted`.
 */
async function many(
  h: ReturnType<typeof setup>,
  prefix: string,
  n: number,
  o: { hooks?: boolean } = {},
) {
  const [recorded] = await h.rows("config");
  const keys = Array.from(
    { length: n },
    (_, i) => `${prefix}${String(i).padStart(4, "0")}.bin`,
  );
  await h.inComponent(async (ctx) => {
    const db = (ctx as unknown as Insert).db;
    let hash = recorded?.hash;
    if (o.hooks === false) {
      const {
        onUploadedHandle: _uploaded,
        onDeletedHandle: _deleted,
        ...config
      } = (recorded as Row).config as Record<string, unknown>;
      hash = "test-config-without-hooks";
      // Older than the recorded one, so that stays the newest.
      await db.insert("config", {
        hash,
        config: { ...config, hash },
        updatedAt: 0,
      });
    }
    for (const key of keys) {
      await db.insert("objects", {
        store: "files",
        key,
        owner: "user_1",
        status: "ready",
        size: 3,
        etag: `"${key}"`,
        origin: "upload",
        configHash: hash,
        createdAt: NOW,
        readyAt: NOW,
      });
    }
  });
  for (const key of keys) await h.upload(key, "abc");
  return keys;
}

describe("registerPage", () => {
  test("a new job reads the exact range, and marks the cursor it saves", () => {
    const first = registerPage("p/", undefined);
    expect(first.range).toEqual({ gte: "p/", lt: "p0" });
    expect(first.cursor).toBeNull();
    const saved = first.save("c1");
    expect(saved).not.toBe("c1");
    const next = registerPage("p/", saved);
    expect(next.range).toEqual({ gte: "p/", lt: "p0" });
    expect(next.cursor).toBe("c1");
    expect(registerPage("", undefined).range).toEqual({ gte: "" });
  });

  test("a job paging from before 0.3.0 finishes on 0.2.1's range, its cursor as Convex gave it", () => {
    const legacy = registerPage("p/", "c0");
    expect(legacy.range).toEqual({ gte: "p/", lt: "p/\u{10FFFF}" });
    expect(legacy.cursor).toBe("c0");
    expect(legacy.save("c1")).toBe("c1");
    expect(registerPage("", "c0").range).toEqual({
      gte: "",
      lt: "\u{10FFFF}",
    });
  });
});

describe("deletePrefix", () => {
  test("deletePrefix of 1 200 rows makes 2 deleteMany calls and leaves 1 200 tombstones; rows outside the prefix are untouched", async () => {
    const h = setup({ files: minio });
    const { t, fake, objects, rows, settle, ready } = h;
    const outside = await ready({ key: "keep/x.png" });
    const next = await ready({ key: "p0/x.png" });
    // Another tenant's object under the prefix is not this call's to delete.
    const theirs = await ready({ key: "p/theirs.png", tenant: "org_2" });
    // Without hooks: 1 200 onDeleted calls would take the test minutes.
    const keys = await many(h, "p/", 1200, { hooks: false });
    const deleteMany = vi.spyOn(fake, "deleteMany");
    const one = vi.spyOn(fake, "delete");

    const jobId = await t.run((ctx) =>
      objects.deletePrefix(ctx, { store: "files", prefix: "p/" }),
    );
    await settle();

    expect(deleteMany).toHaveBeenCalledTimes(2);
    expect(deleteMany.mock.calls.map((c) => c[1].length)).toEqual([1000, 200]);
    expect(one).not.toHaveBeenCalled();
    const all = await rows("objects");
    const deleted = all.filter((r) => r.status === "deleted");
    expect(deleted).toHaveLength(1200);
    expect(deleted.map((r) => r.key).sort()).toEqual(keys);
    for (const r of deleted) {
      expect(r.deletedAt).toBeTypeOf("number");
      expect(r.purgeAt).toBeTypeOf("number");
    }
    for (const id of [outside.id, next.id, theirs.id]) {
      expect(all.find((r) => r._id === id)).toMatchObject({ status: "ready" });
    }
    expect([...fake.objects.keys()].sort()).toEqual([
      "keep/x.png",
      "p/theirs.png",
      "p0/x.png",
    ]);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      kind: "deletePrefix",
      status: "done",
      progress: { objects: 1200, failed: 0 },
    });
  }, 180_000);

  test("deletePrefix deletes a key with U+10FFFF right after the prefix", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const edge = await ready({ key: "p/\u{10FFFF}x" });
    const plain = await ready({ key: "p/a" });
    const outside = await ready({ key: "p0/x" });
    const jobId = await t.run((ctx) =>
      objects.deletePrefix(ctx, { store: "files", prefix: "p/" }),
    );
    await settle();
    expect(await row(edge.id)).toMatchObject({ status: "deleted" });
    expect(await row(plain.id)).toMatchObject({ status: "deleted" });
    expect(await row(outside.id)).toMatchObject({ status: "ready" });
    expect([...fake.objects.keys()]).toEqual(["p0/x"]);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 2 },
    });
  });

  test("a tenant's deletePrefix deletes only that tenant's rows", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const mine = await ready({ key: "p/a.png", tenant: "org_1" });
    const none = await ready({ key: "p/b.png" });
    const other = await ready({ key: "p/c.png", tenant: "org_2" });
    await t.run((ctx) =>
      objects.deletePrefix(ctx, {
        store: "files",
        prefix: "p/",
        tenant: "org_1",
      }),
    );
    await settle();
    expect(await row(mine.id)).toMatchObject({ status: "deleted" });
    expect(await row(none.id)).toMatchObject({ status: "ready" });
    expect(await row(other.id)).toMatchObject({ status: "ready" });
    expect([...fake.objects.keys()].sort()).toEqual(["p/b.png", "p/c.png"]);
    expect(script.deleted).toMatchObject([{ id: mine.id, tenant: "org_1" }]);
  });

  test("without batchDelete each object is deleted one by one", async () => {
    const h = setup({ files: minio }, { capabilities: { batchDelete: false } });
    const { t, fake, objects, rows, settle, ready } = h;
    await ready({ key: "keep/x.png" });
    await many(h, "p/", 3);
    const deleteMany = vi.spyOn(fake, "deleteMany");
    const one = vi.spyOn(fake, "delete");
    const jobId = await t.run((ctx) =>
      objects.deletePrefix(ctx, { store: "files", prefix: "p/" }),
    );
    await settle();
    expect(deleteMany).not.toHaveBeenCalled();
    expect(one).toHaveBeenCalledTimes(3);
    expect(
      (await rows("objects")).filter((r) => r.status === "deleted"),
    ).toHaveLength(3);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 3 },
    });
  });

  test("without batchDelete a 2 000-row deletePrefix never has more than 500 per-object deletes outstanding", async () => {
    const h = setup({ files: minio }, { capabilities: { batchDelete: false } });
    const { t, fake, objects, rows, ready } = h;
    await ready({ key: "keep/x.png" });
    await many(h, "p/", 2000, { hooks: false });
    // Each per-object delete is queued on the cleanup pool and done once its
    // provider delete returns: outstanding = queued − deleted.
    let queued = 0;
    let deleted = 0;
    let most = 0;
    const enqueue = cleanupPool.enqueueAction.bind(cleanupPool);
    vi.spyOn(cleanupPool, "enqueueAction").mockImplementation(
      async (...args) => {
        queued++;
        most = Math.max(most, queued - deleted);
        return await enqueue(...args);
      },
    );
    const remove = fake.delete.bind(fake);
    vi.spyOn(fake, "delete").mockImplementation(async (...args) => {
      await remove(...args);
      deleted++;
    });
    const jobId = await t.run((ctx) =>
      objects.deletePrefix(ctx, { store: "files", prefix: "p/" }),
    );
    // Many short waves of pool work: step the fake clock instead of
    // `advance`, whose scan of every scheduled function per due time grows
    // with the thousands of cleans.
    const done = async () =>
      (await t.run((ctx) => objects.job(ctx, jobId)))?.status === "done";
    for (let i = 0; i < 20_000 && !(i % 100 === 0 && (await done())); i++) {
      await t.finishInProgressScheduledFunctions();
      vi.advanceTimersByTime(250);
    }
    expect(queued).toBe(2000);
    expect(deleted).toBe(2000);
    // The job hands out a full 500, and never more.
    expect(most).toBe(MAX_CLEANS);
    expect(
      (await rows("objects")).filter((r) => r.status === "deleted"),
    ).toHaveLength(2000);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 2000, failed: 0 },
    });
  }, 300_000);

  test("a key the batch delete refuses is handed to the per-object delete, which retries it", async () => {
    const h = setup({ files: minio });
    const { t, fake, objects, rows, settle, ready } = h;
    await ready({ key: "keep/x.png" });
    await many(h, "p/", 3);
    vi.spyOn(fake, "deleteMany").mockImplementationOnce(async (_ctx, keys) => {
      for (const k of keys) if (k !== "p/0001.bin") fake.objects.delete(k);
      return { failed: [{ key: "p/0001.bin", code: "AccessDenied" }] };
    });
    const one = vi.spyOn(fake, "delete");
    await t.run((ctx) =>
      objects.deletePrefix(ctx, { store: "files", prefix: "p/" }),
    );
    await settle();
    expect(one.mock.calls.map((c) => c[1])).toEqual(["p/0001.bin"]);
    expect(
      (await rows("objects")).filter((r) => r.status === "deleted"),
    ).toHaveLength(3);
    expect([...fake.objects.keys()]).toEqual(["keep/x.png"]);
  });

  test("the job is done only once every object it handed over is a tombstone", async () => {
    const h = setup({ files: minio });
    const { t, fake, objects, rows, settle, advance, ready } = h;
    await ready({ key: "keep/x.png" });
    await many(h, "p/", 3);
    vi.spyOn(fake, "deleteMany").mockImplementationOnce(async (_ctx, keys) => {
      for (const k of keys) if (k !== "p/0001.bin") fake.objects.delete(k);
      return { failed: [{ key: "p/0001.bin", code: "AccessDenied" }] };
    });
    // The per-object delete fails too, through all its retries.
    fake.fail("delete", 5, new ObjectsError("PROVIDER", "SlowDown"));
    const jobId = await t.run((ctx) =>
      objects.deletePrefix(ctx, { store: "files", prefix: "p/" }),
    );
    await settle();
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "running",
      progress: { objects: 2 },
    });
    const waiting = await t.run((ctx) =>
      objects.jobItems(ctx, jobId, {
        status: "queued",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(waiting.page.map((i) => i.key)).toEqual(["p/0001.bin"]);
    // Housekeeping retries the delete an hour later; then the job is done.
    await advance(2 * HOUR);
    expect(fake.objects.has("p/0001.bin")).toBe(false);
    expect(
      (await rows("objects")).filter((r) => r.status === "deleted"),
    ).toHaveLength(3);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 3, failed: 0 },
    });
  });

  test("an upload link still live keeps the key held as a stray after the prefix delete", async () => {
    const { t, objects, row, rows, settle, ready } = setup({ files: minio });
    const { id, key } = await ready({ key: "p/a.png" });
    await t.run((ctx) =>
      objects.deletePrefix(ctx, { store: "files", prefix: "p/" }),
    );
    await settle();
    const r = (await row(id)) as Row;
    expect(r).toMatchObject({ status: "deleted" });
    // The link signed at creation may still write the key for `uploadTtl`.
    expect(r.strays).toMatchObject([{ key, after: NOW + 15 * 60_000 }]);
    expect(await rows("strayKeys")).toMatchObject([{ key, object: id }]);
    await expect(
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "user_2",
          key,
          contentType: "image/png",
          size: 5,
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
  });

  test("a prefix outside the store's keyPrefix is refused", async () => {
    const { t, objects } = setup({ files: { ...minio, keyPrefix: "app/" } });
    await expect(
      t.run((ctx) =>
        objects.deletePrefix(ctx, { store: "files", prefix: "other/" }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_INVALID" } });
  });

  test("a prefix with a lone surrogate is KEY_INVALID, and no job starts", async () => {
    const { t, objects, rows } = setup({
      files: { ...minio, keyPrefix: "app/" },
    });
    await expect(
      t.run((ctx) =>
        objects.deletePrefix(ctx, { store: "files", prefix: "app/\uD800" }),
      ),
    ).rejects.toMatchObject({
      data: {
        code: "KEY_INVALID",
        message: "invalid prefix: not well-formed Unicode (a lone surrogate)",
      },
    });
    expect(await rows("jobs")).toEqual([]);
  });
});
