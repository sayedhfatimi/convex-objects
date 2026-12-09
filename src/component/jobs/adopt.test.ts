/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../../test/app/script.js";
import { minio, NOW, owners, type Row, setup } from "../../../test/harness.js";
import type { FakeObject } from "../../providers/fake.js";
import { resetAdapters } from "../../providers/registry.js";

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

describe("adoption", () => {
  test("adopting a prefix of 2 500 fake objects registers 2 500 rows over 3 pages, owners from the handle in 250-key batches", async () => {
    const { t, fake, objects, rows, settle } = setup({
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
    expect(all).toHaveLength(2500);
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
    // The quota counts what was adopted, per owner.
    const usage = await rows("usage");
    expect(usage).toHaveLength(5);
    expect(usage.reduce((n, u) => n + (u.count as number), 0)).toBe(2500);
    expect(usage.reduce((n, u) => n + (u.bytes as number), 0)).toBe(bytes);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      kind: "adopt",
      status: "done",
      progress: { objects: 2500, bytes, failed: 0, skipped: 0 },
    });

    // A second run finds everything registered: nothing new, no owner asked.
    const again = await t.run((ctx) =>
      objects.adopt(ctx, { store: "files", prefix: "u/", owner: owners }),
    );
    await settle();
    expect(await rows("objects")).toHaveLength(2500);
    expect(script.ownerCalls).toHaveLength(10);
    expect(await t.run((ctx) => objects.job(ctx, again))).toMatchObject({
      status: "done",
      progress: { objects: 0, bytes: 0, skipped: 0 },
    });
    const missing = await t.run((ctx) =>
      objects.jobItems(ctx, again, { paginationOpts: page }),
    );
    expect(missing.page).toEqual([]);
  }, 120_000);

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
    expect(job?.error).toMatch(/one owner .* per key/);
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
});
