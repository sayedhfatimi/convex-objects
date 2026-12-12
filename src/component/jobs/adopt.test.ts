/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../../test/app/script.js";
import { minio, NOW, owners, type Row, setup } from "../../../test/harness.js";
import { createFakeAdapter, type FakeObject } from "../../providers/fake.js";
import { registerAdapter, resetAdapters } from "../../providers/registry.js";
import { ObjectsError } from "../../shared/types.js";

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

/** Puts an object straight into the fake bucket, as if it was there before the register. */
function seed(
  bucket: Map<string, FakeObject>,
  key: string,
  size: number,
  lastModified: number,
) {
  bucket.set(key, {
    body: new Uint8Array(size),
    etag: `"etag-${lastModified}"`,
    lastModified,
  });
}

const page = { numItems: 1000, cursor: null };
const OTHER = "http://127.0.0.1:9100";

describe("adoption", () => {
  test("adopting a prefix of 2 500 fake objects registers 2 500 rows over 3 pages, owners from the handle in 250-key batches", async () => {
    const { t, fake, objects, rows, settle, ready } = setup({
      files: { ...minio, quota: { perOwner: { bytes: "1 GB" } } },
    });
    const keys: string[] = [];
    for (let i = 0; i < 2500; i++) {
      const key = `u/user_${i % 5}/${String(i).padStart(4, "0")}.bin`;
      keys.push(key);
      seed(fake.objects, key, 10 + (i % 7), 1_700_000_000_000 + i);
    }
    // Outside the prefix: never listed, never registered.
    seed(fake.objects, "other/x.bin", 3, 1);
    // Register-only rows: one between listed keys #1000 and #1001 (the
    // first two pages' boundary), one past the last listed key.
    const sorted = [...keys].sort();
    const between = `${sorted[999]}~`;
    expect(between > (sorted[999] as string)).toBe(true);
    expect(between < (sorted[1000] as string)).toBe(true);
    const gone = [
      await ready({ key: between }, "12345"),
      await ready({ key: "u/zzz.bin" }, "12345"),
    ];
    for (const g of gone) fake.objects.delete(g.key);
    script.owners = (batch) => batch.map((k) => k.split("/")[1] ?? null);
    const list = vi.spyOn(fake, "list");
    const jobId = await t.run((ctx) =>
      objects.adopt(ctx, { store: "files", prefix: "u/", owner: owners }),
    );
    await settle();

    expect(list).toHaveBeenCalledTimes(3);
    expect(script.ownerCalls).toHaveLength(10);
    for (const call of script.ownerCalls) {
      expect(call.store).toBe("files");
      expect(call.keys.length).toBeLessThanOrEqual(250);
    }
    expect(script.ownerCalls.flatMap((c) => c.keys).sort()).toEqual(
      [...keys].sort(),
    );

    const all = await rows("objects");
    expect(all).toHaveLength(2502);
    const byKey = new Map(all.map((r) => [r.key as string, r]));
    for (const key of keys) {
      const obj = fake.objects.get(key) as FakeObject;
      const r = byKey.get(key) as Row;
      expect(r).toMatchObject({
        store: "files",
        owner: key.split("/")[1],
        status: "ready",
        origin: "adopted",
        size: obj.body.length,
        etag: obj.etag,
        readyAt: obj.lastModified,
      });
      expect(typeof r.configHash).toBe("string");
      expect(r.componentKey).toBeUndefined();
      expect(r.tenant).toBeUndefined();
    }
    const bytes = keys.reduce(
      (n, k) => n + (fake.objects.get(k) as FakeObject).body.length,
      0,
    );
    // The quota counts what was adopted, per owner, beside the 2 uploads.
    const expectUsage = async () => {
      const usage = await rows("usage");
      expect(usage).toHaveLength(5);
      expect(usage.reduce((n, u) => n + (u.count as number), 0)).toBe(2502);
      expect(usage.reduce((n, u) => n + (u.bytes as number), 0)).toBe(
        bytes + 10,
      );
    };
    await expectUsage();
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      kind: "adopt",
      status: "done",
      progress: { objects: 2500, bytes, failed: 0, skipped: 0 },
    });
    const expectMissing = async (job: string) => {
      const items = await t.run((ctx) =>
        objects.jobItems(ctx, job, { paginationOpts: page }),
      );
      expect(
        items.page.map((i) => ({
          key: i.key,
          objectId: i.objectId,
          status: i.status,
        })),
      ).toEqual(
        gone.map((g) => ({ key: g.key, objectId: g.id, status: "missing" })),
      );
    };
    await expectMissing(jobId);

    // A second run finds everything registered: nothing new, no owner asked.
    const again = await t.run((ctx) =>
      objects.adopt(ctx, { store: "files", prefix: "u/", owner: owners }),
    );
    await settle();
    expect(await rows("objects")).toHaveLength(2502);
    expect(script.ownerCalls).toHaveLength(10);
    expect(await t.run((ctx) => objects.job(ctx, again))).toMatchObject({
      status: "done",
      progress: { objects: 0, bytes: 0, skipped: 0 },
    });
    // The quota is unchanged, and the gone rows are reported again.
    await expectUsage();
    await expectMissing(again);
  }, 120_000);

  test("the merge follows UTF-8 byte order across a listing page boundary", async () => {
    const { t, fake, objects, rows, settle, ready } = setup({ files: minio });
    for (let i = 0; i < 999; i++) {
      seed(fake.objects, `u/a/${String(i).padStart(4, "0")}`, 1, i + 1);
    }
    // As bytes U+FF21 (EF BC A1) sorts before U+1F600 (F0 9F 98 80): the
    // first page ends at the fullwidth key, the emoji is on the second.
    const fullwidth = "u/\uFF21.bin";
    const emoji = "u/\u{1F600}.bin";
    seed(fake.objects, emoji, 1, 1000);
    seed(fake.objects, fullwidth, 1, 1001);
    // A register-only key between them.
    const gone = await ready({ key: "u/\uFF21z.bin" });
    fake.objects.delete(gone.key);
    const list = vi.spyOn(fake, "list");
    const jobId = await t.run((ctx) =>
      objects.adopt(ctx, { store: "files", prefix: "u/", owner: "sys" }),
    );
    await settle();
    expect(list).toHaveBeenCalledTimes(2);
    const pages = await Promise.all(
      list.mock.results.map((r) => r.value as ReturnType<typeof fake.list>),
    );
    expect(pages[0]?.items.at(-1)?.key).toBe(fullwidth);
    expect(pages[1]?.items.map((i) => i.key)).toEqual([emoji]);
    expect(await rows("objects")).toHaveLength(1002);
    const items = await t.run((ctx) =>
      objects.jobItems(ctx, jobId, { paginationOpts: page }),
    );
    expect(items.page).toMatchObject([
      { key: gone.key, objectId: gone.id, status: "missing" },
    ]);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 1001, skipped: 0 },
    });
  }, 60_000);

  test("adopt registers keys with = and unicode exactly", async () => {
    const { t, fake, objects, rows, settle } = setup({ files: minio });
    const keys = [
      "plutarc/venue=binance/day=2026-12-09/trades.parquet",
      "plutarc/données/été 😀.bin",
      "plutarc/a b+c=d%20e.txt",
    ];
    keys.forEach((k, i) => {
      seed(fake.objects, k, 4, 1_700_000_000_000 + i);
    });
    await t.run((ctx) =>
      objects.adopt(ctx, { store: "files", prefix: "plutarc/", owner: "sys" }),
    );
    await settle();
    expect((await rows("objects")).map((r) => r.key).sort()).toEqual(
      [...keys].sort(),
    );
    for (const key of keys) {
      const info = await t.run((ctx) => objects.getByKey(ctx, "files", key));
      expect(info).toMatchObject({ key, owner: "sys", origin: "adopted" });
      expect(
        await t.run((ctx) => objects.downloadUrl(ctx, { store: "files", key })),
      ).toContain("fake://get/");
    }
  });

  test("keys the owner handle maps to null are skipped and counted, as are keys the register can't take", async () => {
    const { t, fake, objects, rows, settle } = setup({ files: minio });
    for (const [i, key] of [
      "u/a.bin",
      "u/b.bin",
      "u/tmp/c.bin",
      "u/tmp/d.bin",
      // An S3 "folder" placeholder and a key with an empty segment.
      "u/dir/",
      "u//e.bin",
    ].entries()) {
      seed(fake.objects, key, 2, 1_700_000_000_000 + i);
    }
    script.owners = (batch) =>
      batch.map((k) => (k.startsWith("u/tmp/") ? null : "user_1"));
    const jobId = await t.run((ctx) =>
      objects.adopt(ctx, {
        store: "files",
        prefix: "u/",
        owner: owners,
        tenant: "org_1",
      }),
    );
    await settle();
    // The unsafe keys never reach the owner query.
    expect(script.ownerCalls.flatMap((c) => c.keys).sort()).toEqual([
      "u/a.bin",
      "u/b.bin",
      "u/tmp/c.bin",
      "u/tmp/d.bin",
    ]);
    const all = await rows("objects");
    expect(all.map((r) => r.key).sort()).toEqual(["u/a.bin", "u/b.bin"]);
    // The tenant comes from the job.
    expect(all.every((r) => r.tenant === "org_1")).toBe(true);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 2, bytes: 4, skipped: 4 },
    });
  });

  test("an owner query answering the wrong number of owners fails the job", async () => {
    const { t, fake, objects, rows, settle } = setup({ files: minio });
    seed(fake.objects, "u/a.bin", 2, 1);
    seed(fake.objects, "u/b.bin", 2, 2);
    script.owners = () => ["only-one"];
    const jobId = await t.run((ctx) =>
      objects.adopt(ctx, { store: "files", prefix: "u/", owner: owners }),
    );
    await settle();
    expect(await rows("objects")).toEqual([]);
    const job = await t.run((ctx) => objects.job(ctx, jobId));
    expect(job).toMatchObject({ status: "failed" });
    // As in 0.2.1, word for word.
    expect(job?.error).toBe(
      "the adoption failed: the owner query must answer one owner (a string, or null to skip the key) per key: asked for 2",
    );
  });

  test("a register row whose object is gone appears as a missing item", async () => {
    const { t, fake, objects, settle, ready } = setup({ files: minio });
    const gone = await ready({ key: "u/gone.png" });
    const kept = await ready({ key: "u/kept.png" });
    // Another tenant's row is not this job's to report.
    const theirs = await ready({ key: "u/theirs.png", tenant: "org_2" });
    fake.objects.delete(gone.key);
    fake.objects.delete(theirs.key);
    seed(fake.objects, "u/new.bin", 3, 1);

    for (const reconcile of [true, false]) {
      const jobId = await t.run((ctx) =>
        reconcile
          ? objects.reconcile(ctx, { store: "files", prefix: "u/" })
          : objects.adopt(ctx, { store: "files", prefix: "u/", owner: "sys" }),
      );
      await settle();
      const items = await t.run((ctx) =>
        objects.jobItems(ctx, jobId, {
          status: "missing",
          paginationOpts: page,
        }),
      );
      expect(items.page).toMatchObject([
        { key: "u/gone.png", objectId: gone.id, status: "missing" },
      ]);
      expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
        kind: reconcile ? "reconcile" : "adopt",
        status: "done",
      });
    }
    expect(await t.run((ctx) => objects.get(ctx, kept.id))).toMatchObject({
      status: "ready",
    });
  });

  test("a register row with U+10FFFF right after the prefix is merged: missing once its object is gone", async () => {
    const { t, fake, objects, settle, ready } = setup({ files: minio });
    const gone = await ready({ key: "u/\u{10FFFF}gone" });
    const kept = await ready({ key: "u/\u{10FFFF}kept" });
    fake.objects.delete(gone.key);
    const jobId = await t.run((ctx) =>
      objects.reconcile(ctx, { store: "files", prefix: "u/" }),
    );
    await settle();
    const items = await t.run((ctx) =>
      objects.jobItems(ctx, jobId, { status: "missing", paginationOpts: page }),
    );
    expect(items.page).toMatchObject([
      { key: "u/\u{10FFFF}gone", objectId: gone.id, status: "missing" },
    ]);
    // A registered key the listing shows is not adopted again.
    const adopted = await t.run((ctx) =>
      objects.adopt(ctx, { store: "files", prefix: "u/", owner: "sys" }),
    );
    await settle();
    expect(await t.run((ctx) => objects.job(ctx, adopted))).toMatchObject({
      status: "done",
    });
    expect(await t.run((ctx) => objects.get(ctx, kept.id))).toMatchObject({
      status: "ready",
      owner: "user_1",
    });
  });

  test("mode report inserts no rows", async () => {
    const { t, fake, objects, rows, settle } = setup({ files: minio });
    for (let i = 0; i < 3; i++) seed(fake.objects, `u/${i}.bin`, 5, i + 1);
    const jobId = await t.run((ctx) =>
      objects.reconcile(ctx, { store: "files", prefix: "u/" }),
    );
    await settle();
    expect(await rows("objects")).toEqual([]);
    expect(script.ownerCalls).toEqual([]);
    // What adoption would register is counted.
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      kind: "reconcile",
      status: "done",
      progress: { objects: 3, bytes: 0 },
    });
  });

  test("adopting on a Convex store throws CAPABILITY list", async () => {
    const { t, objects } = setup({ media: { provider: "convex" } });
    await expect(
      t.run((ctx) =>
        objects.adopt(ctx, { store: "media", prefix: "", owner: "sys" }),
      ),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "list" },
    });
    await expect(
      t.run((ctx) => objects.reconcile(ctx, { store: "media", prefix: "" })),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "list" },
    });
  });

  test("a prefix outside the store's keyPrefix is refused", async () => {
    const { t, objects } = setup({ files: { ...minio, keyPrefix: "app/" } });
    await expect(
      t.run((ctx) =>
        objects.adopt(ctx, { store: "files", prefix: "other/", owner: "sys" }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_INVALID" } });
  });

  test("a prefix with a lone surrogate is KEY_INVALID for adopt and reconcile", async () => {
    const { t, objects } = setup({ files: { ...minio, keyPrefix: "app/" } });
    const refused = {
      data: {
        code: "KEY_INVALID",
        message: "invalid prefix: not well-formed Unicode (a lone surrogate)",
      },
    };
    await expect(
      t.run((ctx) =>
        objects.adopt(ctx, {
          store: "files",
          prefix: "app/\uDBFF",
          owner: "sys",
        }),
      ),
    ).rejects.toMatchObject(refused);
    await expect(
      t.run((ctx) =>
        objects.reconcile(ctx, { store: "files", prefix: "app/x\uDC00" }),
      ),
    ).rejects.toMatchObject(refused);
  });
});

/** Runs a component function directly, as its pool or scheduler would. */
function fun(
  t: ReturnType<typeof setup>["t"],
  udfPath: string,
  args: Record<string, unknown>,
) {
  return (
    t as unknown as {
      fun(
        p: { componentPath: string; udfPath: string },
        a: unknown,
      ): Promise<unknown>;
    }
  ).fun({ componentPath: "objects", udfPath }, args);
}

/**
 * The adoption step's next listing returns what the provider holds, then,
 * a second later and before the step registers anything, `cleanup` runs:
 * the page is stale by the time the step uses it.
 */
function cleanupDuringListing(
  fake: ReturnType<typeof setup>["fake"],
  cleanup: () => Promise<unknown>,
) {
  const real = fake.list;
  return vi
    .spyOn(fake, "list")
    .mockImplementationOnce(async (actx, prefix, o) => {
      const page = await real(actx, prefix, o);
      await vi.advanceTimersByTimeAsync(1000);
      await cleanup();
      return page;
    });
}

describe("a listing gone stale before the step registers it", () => {
  const SLOW = new ObjectsError("PROVIDER", "SlowDown");

  async function adoptAll(h: ReturnType<typeof setup>, prefix: string) {
    const jobId = await h.t.run((ctx) =>
      h.objects.adopt(ctx, { store: "files", prefix, owner: "sys" }),
    );
    await h.settle();
    return jobId;
  }

  test("a move's leftover, cleaned and purged meanwhile, is not adopted", async () => {
    const h = setup({
      files: minio,
      other: { ...minio, endpoint: OTHER, keyPrefix: "o/" },
    });
    const far = createFakeAdapter();
    registerAdapter("s3", far, { endpoint: OTHER });
    const { t, fake, objects, rows, settle, advance, ready } = h;
    const { id, key } = await ready({ key: "u/a.bin" });
    // Past the upload link's lifetime: no late-link stray holds the key.
    await advance(16 * 60_000);
    // The source's delete fails for now: its bytes are still listed.
    fake.fail("delete", 5, SLOW);
    await t.run((ctx) =>
      objects.move(ctx, { from: id, to: { store: "other", keyPrefix: "o/" } }),
    );
    await settle();
    const leftover = (await rows("objects")).find((r) => r.movedTo === id);
    expect(leftover).toMatchObject({ status: "deleting", key });
    const list = cleanupDuringListing(fake, async () => {
      await fun(t, "deletes:clean", { id: leftover?._id });
      // Retention 0: purged at once.
      await fun(t, "housekeeping:due", { id: leftover?._id });
    });
    const jobId = await adoptAll(h, "u/");
    expect(list).toHaveBeenCalled();
    expect(fake.objects.has(key)).toBe(false);
    const all = await rows("objects");
    expect(all.find((r) => r._id === leftover?._id)).toBeUndefined();
    expect(all.filter((r) => r.origin === "adopted")).toEqual([]);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 0, skipped: 1 },
    });
  });

  test("a delete under the shortest tombstoneRetention, finished and purged meanwhile, is not adopted", async () => {
    // 1 s: the least a store takes (0 is refused).
    const h = setup({ files: { ...minio, tombstoneRetention: 1 } });
    const { t, fake, objects, rows, settle, advance, ready } = h;
    const { id, key } = await ready({ key: "u/a.bin" });
    await advance(16 * 60_000);
    fake.fail("delete", 5, SLOW);
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect((await rows("objects"))[0]).toMatchObject({ status: "deleting" });
    cleanupDuringListing(fake, async () => {
      await fun(t, "deletes:clean", { id });
      await vi.advanceTimersByTimeAsync(1000);
      await fun(t, "housekeeping:due", { id });
    });
    const jobId = await adoptAll(h, "u/");
    expect(fake.objects.has(key)).toBe(false);
    expect(await rows("objects")).toEqual([]);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 0, skipped: 1 },
    });
  });

  test("a replaced component key's old version, cleaned meanwhile, is not adopted", async () => {
    const h = setup({ files: { ...minio, keyPrefix: "c/" } });
    const { t, fake, objects, row, rows, settle, advance, ready, upload } = h;
    const { id, key: old } = await ready({}, "old");
    await advance(16 * 60_000);
    fake.fail("delete", 5, SLOW);
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const next = (await row(id))?.replacing as { key: string };
    await upload(next.key, "new", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect(await row(id)).toMatchObject({ status: "ready", key: next.key });
    expect(fake.objects.has(old)).toBe(true);
    cleanupDuringListing(fake, () => fun(t, "deletes:clean", { id }));
    const jobId = await adoptAll(h, "c/");
    expect(fake.objects.has(old)).toBe(false);
    expect(await rows("strayKeys")).toEqual([]);
    expect(
      (await rows("objects")).filter((r) => r.origin === "adopted"),
    ).toEqual([]);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 0, skipped: 1 },
    });
  });

  test("an upload the verify sweep discards meanwhile is not adopted", async () => {
    const h = setup({ files: minio });
    const { t, fake, objects, rows, advance, create, upload } = h;
    const { id, key } = await create({ key: "u/s.bin" });
    // Bytes of the wrong type, never reported.
    await upload(key, "<script>", "text/html");
    await advance(16 * 60_000);
    cleanupDuringListing(fake, () => fun(t, "verify:run", { id, sweep: true }));
    const jobId = await adoptAll(h, "u/");
    expect(fake.objects.has(key)).toBe(false);
    expect(await rows("objects")).toEqual([]);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 0, skipped: 1 },
    });
  });

  test("an owner query may answer, per key, an owner with its own tenant; left out, the job's", async () => {
    const { t, fake, objects, rows, settle } = setup({
      files: { ...minio, quota: { perTenant: { bytes: "1 GB" } } },
    });
    for (const [i, k] of ["a", "b", "c", "d", "e"].entries()) {
      seed(fake.objects, `u/${k}.bin`, 10 * (i + 1), i + 1);
    }
    script.owners = (keys) =>
      keys.map(
        (k) =>
          ({
            "u/a.bin": "alice",
            "u/b.bin": { owner: "bob", tenant: "t1" },
            "u/c.bin": { owner: "carol", tenant: null },
            "u/d.bin": null,
            "u/e.bin": { owner: "dave" },
          })[k],
      );
    const jobId = await t.run((ctx) =>
      objects.adopt(ctx, {
        store: "files",
        prefix: "u/",
        owner: owners,
        tenant: "t0",
      }),
    );
    await settle();
    const all = await rows("objects");
    const byKey = new Map(all.map((r) => [r.key, r]));
    expect(byKey.size).toBe(4);
    expect(byKey.get("u/a.bin")).toMatchObject({
      owner: "alice",
      tenant: "t0",
    });
    expect(byKey.get("u/b.bin")).toMatchObject({ owner: "bob", tenant: "t1" });
    expect(byKey.get("u/c.bin")).toMatchObject({ owner: "carol" });
    expect(byKey.get("u/c.bin")?.tenant).toBeUndefined();
    expect(byKey.get("u/e.bin")).toMatchObject({ owner: "dave", tenant: "t0" });
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 4, bytes: 10 + 20 + 30 + 50, skipped: 1 },
    });
    // Each key is counted in its own tenant's quota.
    const usage = (tenant?: string) =>
      t.run((ctx) =>
        objects.usage(ctx, {
          store: "files",
          owner: "x",
          ...(tenant === undefined ? {} : { tenant }),
        }),
      );
    expect((await usage("t0"))?.tenant).toMatchObject({ bytes: 60, count: 2 });
    expect((await usage("t1"))?.tenant).toMatchObject({ bytes: 20, count: 1 });
    expect((await usage())?.tenant).toMatchObject({ bytes: 30, count: 1 });
  });

  test("with per-key tenants, the missing report still covers only the job's tenant", async () => {
    const { t, fake, objects, settle, ready } = setup({ files: minio });
    const mine = await ready({ key: "u/mine.png", tenant: "t0" });
    const theirs = await ready({ key: "u/theirs.png", tenant: "t1" });
    fake.objects.delete(mine.key);
    fake.objects.delete(theirs.key);
    seed(fake.objects, "u/new.bin", 3, 1);
    script.owners = (keys) => keys.map(() => ({ owner: "o", tenant: "t1" }));
    const jobId = await t.run((ctx) =>
      objects.adopt(ctx, {
        store: "files",
        prefix: "u/",
        owner: owners,
        tenant: "t0",
      }),
    );
    await settle();
    const items = await t.run((ctx) =>
      objects.jobItems(ctx, jobId, { status: "missing", paginationOpts: page }),
    );
    expect(items.page).toMatchObject([{ key: "u/mine.png" }]);
    expect(
      await t.run((ctx) => objects.getByKey(ctx, "files", "u/new.bin", "t1")),
    ).toMatchObject({ owner: "o", tenant: "t1" });
  });

  test("a malformed answer fails the job, naming the key and what is wrong", async () => {
    const answers: [unknown, RegExp][] = [
      [{ owner: 5 }, /"owner" is not a string/],
      [{ tenant: "t1" }, /"owner" is not a string/],
      [{ owner: "a", tenant: 3 }, /"tenant" is not a string or null/],
      [{ owner: "a", tenantId: "t1" }, /"tenantId" is not "owner" or "tenant"/],
      [[], /not a string, \{ owner, tenant\? \} or null/],
      [7, /not a string, \{ owner, tenant\? \} or null/],
    ];
    for (const [answer, why] of answers) {
      const { t, fake, objects, rows, settle } = setup({ files: minio });
      seed(fake.objects, "u/a.bin", 2, 1);
      script.owners = () => [answer];
      const jobId = await t.run((ctx) =>
        objects.adopt(ctx, { store: "files", prefix: "u/", owner: owners }),
      );
      await settle();
      expect(await rows("objects")).toEqual([]);
      const job = await t.run((ctx) => objects.job(ctx, jobId));
      expect(job).toMatchObject({ status: "failed" });
      expect(job?.error).toContain(
        'the owner query\'s answer for key "u/a.bin" is not an owner',
      );
      expect(job?.error).toMatch(why);
      expect(job?.error).not.toMatch(/per key: asked for/);
      resetAdapters();
    }
  });
});
