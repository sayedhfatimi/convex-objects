/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, minio, NOW, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";
import { ObjectsError } from "../shared/types.js";

const DAY = 24 * HOUR;
const MiB = 1024 * 1024;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  resetAdapters();
});

const transient = () =>
  new ObjectsError("PROVIDER", "SlowDown: reduce your rate", undefined, {
    providerCode: "SlowDown",
    status: 503,
  });

describe("the sweep", () => {
  test("an upload never reported, with its bytes present at pendingExpiresAt, becomes ready by the sweep", async () => {
    const { fake, row, rows, until, create, upload } = setup({
      files: { ...minio, pendingTtl: "1h", quota: { perOwner: { bytes: 99 } } },
    });
    const { id, key } = await create({ size: 5 });
    await upload(key, "hello!", "image/png");
    await until(NOW + HOUR - 60_000);
    expect(await row(id)).toMatchObject({ status: "pending" });

    await until(NOW + HOUR);
    expect(await row(id)).toMatchObject({
      status: "ready",
      size: 6,
      etag: fake.objects.get(key)?.etag,
      completedBy: "sweep",
    });
    expect(script.uploaded).toMatchObject([
      { id, key, size: 6, replaced: false, completedBy: "sweep" },
    ]);
    expect(await rows("usage")).toMatchObject([{ bytes: 6, count: 1 }]);
  });

  test("the sweep records the stored type of an unreported type-less plain upload", async () => {
    const { row, until, objects, t, upload } = setup({
      files: { ...minio, pendingTtl: "1h" },
    });
    const { id, key } = await t.run(async (ctx) => {
      const r = await objects.createUpload(ctx, {
        store: "files",
        owner: "user_1",
        size: 5,
        plainPut: true,
      });
      const info = await objects.get(ctx, r.id);
      return { id: r.id, key: info?.key as string };
    });
    await upload(key, "hello", "text/csv");
    await until(NOW + HOUR);
    expect(await row(id)).toMatchObject({
      status: "ready",
      contentType: "text/csv",
      completedBy: "sweep",
    });
    expect(script.uploaded).toMatchObject([{ id, contentType: "text/csv" }]);
  });

  test("with nothing uploaded, the row is removed and its reservation released", async () => {
    const { row, rows, advance, create } = setup({
      files: { ...minio, pendingTtl: "1h", quota: { perOwner: { bytes: 99 } } },
    });
    const { id } = await create();
    expect(await rows("usage")).toMatchObject([{ bytes: 5, count: 1 }]);
    await advance(HOUR);
    expect(await row(id)).toBeNull();
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
    expect(script.uploaded).toEqual([]);
  });

  test("bytes of the wrong type are deleted and the row removed", async () => {
    const { fake, row, advance, create, upload } = setup({
      files: { ...minio, pendingTtl: "1h" },
    });
    const { id, key } = await create({ contentType: "image/png" });
    await upload(key, "<html>", "text/html");
    await advance(HOUR);
    expect(await row(id)).toBeNull();
    expect(fake.objects.has(key)).toBe(false);
  });

  test("an open multipart upload is aborted and the row removed", async () => {
    const { t, fake, objects, row, rows, advance } = setup({
      files: {
        ...minio,
        pendingTtl: "1h",
        multipartThreshold: "32 MiB",
        quota: { perOwner: { count: 3 } },
      },
    });
    const { id } = await t.action((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "user_1",
        contentType: "video/mp4",
        size: 40 * MiB,
      }),
    );
    const abort = vi.spyOn(fake, "abortMultipart");
    await advance(HOUR);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(fake.uploads.size).toBe(0);
    expect(await row(id)).toBeNull();
    expect(await rows("usage")).toMatchObject([{ count: 0 }]);
  });

  test("an open multipart gone without a join (aborted elsewhere) is not taken for joined: bytes that show no join are deleted with the row", async () => {
    const { fake, row, rows, until, upload, t, objects } = setup({
      files: {
        ...minio,
        pendingTtl: "1h",
        multipartThreshold: "32 MiB",
        quota: { perOwner: { bytes: "1 GB" } },
      },
    });
    const { id } = await t.action((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "video/mp4",
        size: 40 * MiB,
      }),
    );
    const key = (await row(id))?.key as string;
    fake.uploads.delete("upload-1");
    await upload(key, "not a join", "video/mp4");
    await until(NOW + HOUR + 60_000);
    expect(await row(id)).toBeNull();
    expect(fake.objects.has(key)).toBe(false);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
    expect(script.uploaded).toHaveLength(0);
  });

  test("a join whose abort the provider answers with success (MinIO) is still found by the sweep", async () => {
    const { fake, row, until, t, objects } = setup({
      files: { ...minio, pendingTtl: "1h", multipartThreshold: "32 MiB" },
    });
    const { id } = await t.action((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "video/mp4",
        size: 40 * MiB,
      }),
    );
    const key = (await row(id))?.key as string;
    // Joined by a run whose result was lost.
    const etag = await fake.uploadPart(
      {},
      key,
      "upload-1",
      1,
      new Blob(["joined!"]).stream(),
      7,
    );
    await fake.completeMultipart({}, key, "upload-1", [
      { partNumber: 1, etag },
    ]);
    // MinIO answers 204 to aborting an upload it has completed.
    vi.spyOn(fake, "abortMultipart").mockResolvedValue(undefined);
    await until(NOW + HOUR + 60_000);
    expect(await row(id)).toMatchObject({
      status: "ready",
      size: 7,
      etag: fake.objects.get(key)?.etag,
    });
    expect(script.uploaded).toMatchObject([{ id, completedBy: "sweep" }]);
  });

  test("an upload still being verified at pendingExpiresAt is left to its verification", async () => {
    const { t, fake, objects, row, settle, advance, create, upload, dues } =
      setup({ files: { ...minio, pendingTtl: "1h" } });
    const { id, key } = await create();
    await upload(key, "hello", "image/png");
    vi.advanceTimersByTime(HOUR - 2000);
    // Reported 2 s before its expiry, verification retries past it.
    fake.fail("head", 3, transient());
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect(await row(id)).toMatchObject({
      status: "ready",
      completedBy: "app",
    });
    expect(script.uploaded).toMatchObject([{ id, completedBy: "app" }]);
    // The sweep found it being verified and only looks again in an hour.
    const [again] = await dues(id);
    expect(again).toBeGreaterThan(NOW + HOUR + 59 * 60_000);
    await advance(2 * HOUR);
    expect(await row(id)).toMatchObject({
      status: "ready",
      completedBy: "app",
    });
    expect(script.uploaded).toHaveLength(1);
  });

  test("a sweep that runs out of retries sweeps again an hour later instead of failing", async () => {
    const { fake, row, until, create, upload } = setup({
      files: { ...minio, pendingTtl: "1h" },
    });
    const { id, key } = await create();
    await upload(key, "hello", "image/png");
    fake.fail("head", 5, transient());
    await until(NOW + HOUR);
    const r = await row(id);
    expect(r).toMatchObject({ status: "pending" });
    expect(r?.completedBy).toBeUndefined();
    expect(fake.objects.has(key)).toBe(true);
    await until(NOW + 2 * HOUR + 60_000);
    expect(await row(id)).toMatchObject({
      status: "ready",
      completedBy: "sweep",
    });
  });

  test("sweeps that keep failing for 24 hours after the expiry fail the upload", async () => {
    const { fake, row, until, create, upload, inComponent } = setup({
      files: { ...minio, pendingTtl: "1h" },
    });
    const { id, key } = await create();
    await upload(key, "hello", "image/png");
    fake.fail("head", 10_000, transient());
    // As if it had expired a day before this sweep runs out of retries.
    await inComponent((ctx) =>
      ctx.db.patch(id, { pendingExpiresAt: NOW + HOUR - 24 * HOUR }),
    );
    await until(NOW + HOUR);
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/SlowDown/);
  });

  test("a Convex upload nobody reported is removed", async () => {
    const { t, objects, row, advance } = setup({
      media: { provider: "convex", pendingTtl: "1h" },
    });
    const { id } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "media",
        owner: "o",
        contentType: "image/png",
        size: 4,
      }),
    );
    await advance(HOUR);
    expect(await row(id)).toBeNull();
  });
});

describe("expiry", () => {
  test("an object expiring in an hour is deleted after an hour", async () => {
    const { fake, row, until, ready } = setup({ files: minio });
    const { id, key } = await ready({ expiresAt: NOW + HOUR });
    expect(await row(id)).toMatchObject({ status: "ready" });
    await until(NOW + HOUR - 60_000);
    expect(await row(id)).toMatchObject({ status: "ready" });
    await until(NOW + HOUR);
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
    expect(script.deleted).toMatchObject([{ id, key }]);
  });

  test("a store's expireAfter deletes from when the object became ready", async () => {
    const { row, advance, ready } = setup({
      scratch: { ...minio, keyPrefix: "tmp/", expireAfter: "2h" },
    });
    const { id } = await ready({ store: "scratch" });
    await advance(2 * HOUR);
    expect(await row(id)).toMatchObject({ status: "deleted" });
  });
});

describe("tombstones and failures", () => {
  test("an immutable store's tombstone is purged after retention and its key stays taken", async () => {
    const { t, objects, row, settle, advance, ready, create } = setup({
      files: { ...minio, immutable: true, tombstoneRetention: "1d" },
    });
    const { id } = await ready({ key: "a.png" });
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    // An immutable store never reuses a key: not while its tombstone is
    // kept, and not once it is purged.
    await expect(create({ key: "a.png" })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });

    await advance(DAY);
    expect(await row(id)).toBeNull();
    await expect(create({ key: "a.png" })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
  });

  test("a store that is not immutable frees a purged tombstone's key", async () => {
    const { t, objects, row, settle, advance, ready, create, rows } = setup({
      files: { ...minio, tombstoneRetention: "1d" },
    });
    const { id } = await ready({ key: "a.png" });
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    await advance(DAY);
    expect(await row(id)).toBeNull();
    const again = await create({ key: "a.png" });
    expect(await row(again.id)).toMatchObject({ status: "pending" });
    expect(await rows("retiredKeys")).toEqual([]);
  });

  test("a store that is not immutable frees a discarded upload's key", async () => {
    const { row, until, create, rows } = setup({
      files: { ...minio, pendingTtl: "1h" },
    });
    const { id } = await create({ key: "d.png" });
    await until(NOW + 2 * HOUR);
    expect(await row(id)).toBeNull();
    const again = await create({ key: "d.png" });
    expect(await row(again.id)).toMatchObject({ status: "pending" });
    expect(await rows("retiredKeys")).toEqual([]);
  });

  test("a failed upload's stray bytes are deleted at once and the row purged after retention", async () => {
    const { t, fake, objects, row, settle, advance, create, upload } = setup({
      files: { ...minio, pendingTtl: "1h", tombstoneRetention: "1d" },
    });
    const { id, key } = await create();
    await upload(key, "hello", "image/png");
    fake.fail("head", 100, transient());
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    // Its verification runs out of retries; its cleanup runs as it fails.
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.purgeAt).toEqual(expect.any(Number));
    expect(fake.objects.has(key)).toBe(false);

    await advance(DAY);
    expect(await row(id)).toBeNull();
  });

  test("a failed multipart upload left open is aborted at once", async () => {
    const { t, fake, objects, row, settle } = setup({
      files: { ...minio, pendingTtl: "1h", multipartThreshold: "32 MiB" },
    });
    const { id } = await t.action((ctx) =>
      objects.createUpload(ctx, {
        store: "files",
        owner: "o",
        contentType: "video/mp4",
        size: 40 * MiB,
      }),
    );
    fake.fail("completeMultipart", 100, transient());
    await t.run((ctx) =>
      objects.completeUpload(ctx, {
        id,
        parts: [{ partNumber: 1, etag: '"x"' }],
      }),
    );
    // Its verification runs out of retries; its cleanup runs as it fails.
    await settle();
    expect(fake.uploads.size).toBe(0);
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.uploadId).toBeUndefined();
    expect(r?.purgeAt).toEqual(expect.any(Number));
  });

  test("a failed upload's key can't be taken while its link may still write it; then a new upload keeps its bytes", async () => {
    const { t, fake, objects, row, settle, advance, create, upload } = setup({
      files: { ...minio, pendingTtl: "1h" },
    });
    const first = await create({ key: "k.png" });
    await upload("k.png", "first", "image/png");
    fake.fail("head", 5, transient());
    await t.run((ctx) => objects.completeUpload(ctx, { id: first.id }));
    await settle();
    // Its cleanup ran at once, but its link can still write the key: the
    // late-link stray owes a delete there, so a new owner's bytes would go
    // with it.
    expect(await row(first.id)).toMatchObject({ status: "failed" });
    expect((await row(first.id))?.purgeAt).toEqual(expect.any(Number));
    expect(fake.objects.has("k.png")).toBe(false);
    await expect(create({ key: "k.png" })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });

    await advance(HOUR);
    expect((await row(first.id))?.strays).toBeUndefined();
    const second = await create({ key: "k.png" });
    await upload("k.png", "again", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id: second.id }));
    await settle();
    expect(await row(second.id)).toMatchObject({ status: "ready" });

    await advance(DAY);
    expect(new TextDecoder().decode(fake.objects.get("k.png")?.body)).toBe(
      "again",
    );
  });
});

describe("a failed upload's key frees once no upload link can write it", () => {
  const MIN = 60_000;
  /** The default `uploadTtl`; the default `pendingTtl` is a day. */
  const UPLOAD_TTL = 15 * MIN;

  /**
   * `key` is taken until the link issued at `issuedAt` expires, a minute
   * before included, and free from then on: a new upload at it is `pending`.
   */
  async function freesWithTheLink(
    h: ReturnType<typeof setup>,
    key: string,
    issuedAt: number,
    input: Parameters<ReturnType<typeof setup>["create"]>[0] = {},
  ) {
    const { row, until, create } = h;
    await expect(create({ ...input, key })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    await until(issuedAt + UPLOAD_TTL - MIN);
    await expect(create({ ...input, key })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    await until(issuedAt + UPLOAD_TTL);
    const again = await create({ ...input, key });
    expect(await row(again.id)).toMatchObject({ status: "pending" });
    return again;
  }

  test("completeUpload with no bytes: the key is free after the link's uploadTtl, not after housekeeping", async () => {
    const h = setup({ files: minio });
    const { t, objects, row, settle, create } = h;
    const first = await create({ key: "r.png" });
    await t.run((ctx) => objects.completeUpload(ctx, { id: first.id }));
    await settle();
    expect(await row(first.id)).toMatchObject({
      status: "failed",
      failure: "no object was uploaded",
    });
    // The failure's cleanup ran at once: kept until its retention.
    expect((await row(first.id))?.purgeAt).toEqual(expect.any(Number));

    const second = await freesWithTheLink(h, "r.png", NOW);
    // The failure itself stays, listed beside the new upload.
    const { page } = await t.run((ctx) =>
      objects.list(ctx, {
        owner: "user_1",
        store: "files",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(page).toMatchObject([
      { id: first.id, key: "r.png", status: "failed" },
      { id: second.id, key: "r.png", status: "pending" },
    ]);
  });

  test("getByKey answers the failure until a new upload registers the key", async () => {
    const h = setup({ files: minio });
    const { t, objects, settle, until, create } = h;
    const first = await create({ key: "g.png" });
    await t.run((ctx) => objects.completeUpload(ctx, { id: first.id }));
    await settle();
    await until(NOW + UPLOAD_TTL);
    expect(
      await t.run((ctx) => objects.getByKey(ctx, "files", "g.png")),
    ).toMatchObject({ id: first.id, status: "failed" });
    const second = await create({ key: "g.png" });
    expect(
      await t.run((ctx) => objects.getByKey(ctx, "files", "g.png")),
    ).toMatchObject({ id: second.id, status: "pending" });
  });

  test("a size over maxSize", async () => {
    const h = setup({ files: { ...minio, maxSize: 5 } });
    const { t, fake, objects, row, settle, create, upload } = h;
    const { id } = await create({ key: "s.png", size: 5 });
    await upload("s.png", "toobig", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect((await row(id))?.failure).toMatch(/over store "files"'s limit/);
    expect(fake.objects.has("s.png")).toBe(false);
    await freesWithTheLink(h, "s.png", NOW, { size: 5 });
  });

  test("a stored type other than the declared one", async () => {
    const h = setup({ files: minio });
    const { t, objects, row, settle, create, upload } = h;
    const { id } = await create({ key: "t.png" });
    await upload("t.png", "hello", "text/html");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect((await row(id))?.failure).toMatch(/stored as text\/html/);
    await freesWithTheLink(h, "t.png", NOW);
  });

  test("a real size past the quota", async () => {
    const h = setup({ files: { ...minio, quota: { perOwner: { bytes: 5 } } } });
    const { t, objects, row, rows, settle, create, upload } = h;
    const { id } = await create({ key: "q.png", size: 5 });
    await upload("q.png", "hello!", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect((await row(id))?.failure).toMatch(/6 bytes stored, 5 declared/);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
    await freesWithTheLink(h, "q.png", NOW, { size: 5 });
  });

  test("a verification that ran out of retries", async () => {
    const h = setup({ files: minio });
    const { t, fake, objects, row, settle, create, upload } = h;
    const { id } = await create({ key: "v.png" });
    await upload("v.png", "hello", "image/png");
    fake.fail("head", 5, transient());
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect((await row(id))?.failure).toMatch(/verification failed/);
    expect(fake.objects.has("v.png")).toBe(false);
    await freesWithTheLink(h, "v.png", NOW);
  });

  test("a sweep that kept failing: its link long expired, the key is free once it fails", async () => {
    const { fake, row, until, create, upload, inComponent } = setup({
      files: { ...minio, pendingTtl: "1h" },
    });
    const { id } = await create({ key: "w.png" });
    await upload("w.png", "hello", "image/png");
    fake.fail("head", 10_000, transient());
    // As if it had expired a day before this sweep runs out of retries.
    await inComponent((ctx) =>
      ctx.db.patch(id, { pendingExpiresAt: NOW + HOUR - DAY }),
    );
    await until(NOW + HOUR);
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.purgeAt).toEqual(expect.any(Number));
    expect(fake.objects.has("w.png")).toBe(false);
    const again = await create({ key: "w.png" });
    expect(await row(again.id)).toMatchObject({ status: "pending" });
  });

  test("a replace that failed in place frees its key after the replacement's link expires", async () => {
    const h = setup({ files: minio });
    const { t, objects, row, settle, ready, upload } = h;
    const { id } = await ready(
      { key: "doc.json", contentType: "application/json" },
      "{}",
    );
    const issuedAt = Date.now();
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "application/json", size: 6 }),
    );
    await upload("doc.json", "<html>", "text/html");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    const r = await row(id);
    expect(r?.failure).toMatch(/previous version was overwritten/);
    expect(r?.purgeAt).toEqual(expect.any(Number));
    await freesWithTheLink(h, "doc.json", issuedAt, {
      contentType: "application/json",
    });
  });

  test("an immutable store keeps a failed upload's key taken, cleaned up and purged or not", async () => {
    const { t, objects, row, settle, until, create } = setup({
      files: { ...minio, immutable: true, tombstoneRetention: "1d" },
    });
    const { id } = await create({ key: "i.png" });
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect((await row(id))?.purgeAt).toEqual(expect.any(Number));
    await until(NOW + UPLOAD_TTL + HOUR);
    await expect(create({ key: "i.png" })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    await until(NOW + DAY + HOUR);
    expect(await row(id)).toBeNull();
    await expect(create({ key: "i.png" })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
  });
});

describe("immutable keys stay taken once their rows are gone", () => {
  const MIN = 60_000;
  const stores = {
    files: {
      ...minio,
      immutable: true,
      tombstoneRetention: "1d",
      pendingTtl: "1h",
    },
    other: { ...minio, bucket: "bkt2" },
  };

  /** Every way to take `key` in `files` again: an upload, a key copy, a put, a key move. */
  async function takes(h: ReturnType<typeof setup>, key: string) {
    const { t, objects, create, ready } = h;
    const source = await ready({ store: "other", key: `src-${key}` });
    const attempts: [string, () => Promise<unknown>][] = [
      ["create", () => create({ key })],
      [
        "copy",
        () =>
          t.run((ctx) =>
            objects.copy(ctx, { from: source.id, to: { store: "files", key } }),
          ),
      ],
      [
        "move",
        () =>
          t.run((ctx) =>
            objects.move(ctx, { from: source.id, to: { store: "files", key } }),
          ),
      ],
      [
        "put",
        () =>
          t.action((ctx) =>
            objects.put(ctx, {
              store: "files",
              owner: "user_1",
              key,
              body: "x",
              contentType: "image/png",
            }),
          ),
      ],
    ];
    for (const [how, attempt] of attempts) {
      await expect(attempt(), how).rejects.toMatchObject({
        data: { code: "KEY_TAKEN" },
      });
    }
  }

  test("a purged tombstone's key", async () => {
    const h = setup(stores);
    const { t, objects, row, settle, advance, ready, rows } = h;
    const { id } = await ready({ key: "t.png" });
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    await advance(DAY);
    expect(await row(id)).toBeNull();
    expect(await rows("retiredKeys")).toMatchObject([
      { store: "files", key: "t.png" },
    ]);
    await takes(h, "t.png");
  });

  test("a purged failed upload's key", async () => {
    const h = setup(stores);
    const { t, objects, row, settle, advance, create, upload } = h;
    const { id } = await create({ key: "f.png" });
    await upload("f.png", "hello", "text/plain");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect(await row(id)).toMatchObject({ status: "failed" });
    await advance(DAY + HOUR);
    expect(await row(id)).toBeNull();
    await takes(h, "f.png");
  });

  test("a moved object's old key, once its leftover is purged", async () => {
    const h = setup(stores);
    const { t, objects, rows, settle, advance, ready } = h;
    const { id } = await ready({ key: "m.png" });
    await t.run((ctx) =>
      objects.move(ctx, { from: id, to: { store: "other", key: "moved.png" } }),
    );
    await settle();
    await advance(DAY + HOUR);
    expect((await rows("objects")).some((r) => r.key === "m.png")).toBe(false);
    await takes(h, "m.png");
  });

  test("a discarded upload's key", async () => {
    const h = setup(stores);
    const { row, until, create } = h;
    const { id } = await create({ key: "d.png" });
    await until(NOW + 2 * HOUR);
    expect(await row(id)).toBeNull();
    await takes(h, "d.png");
  });

  test("adopt skips a retired key", async () => {
    const h = setup(stores);
    const { t, fake, objects, row, rows, settle, advance, ready } = h;
    const { id } = await ready({ key: "u/a.png" });
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    await advance(DAY + 2 * MIN);
    expect(await row(id)).toBeNull();
    // Bytes at the key again, written by something else.
    await fake.put({}, "u/a.png", "again", { contentLength: 5 });
    const jobId = await t.run((ctx) =>
      objects.adopt(ctx, { store: "files", prefix: "u/", owner: "sys" }),
    );
    await settle();
    expect(await rows("objects")).toEqual([]);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 0, skipped: 1 },
    });
  });

  test("a store made immutable later keeps its older rows' keys", async () => {
    const h = setup(stores);
    const { t, objects, row, settle, advance, rows } = h;
    const { id } = await h.ready({ key: "late.png" });
    // As if the object was made under an older config, in which the store
    // was not immutable yet: the newest config declares it immutable.
    await h.inComponent((ctx) =>
      ctx.db.patch(id, { configHash: "mutable-then" }),
    );
    await h.inComponent(async (ctx) => {
      const [config] = (await ctx.db.query("config").collect()) as unknown as {
        config: { stores: Record<string, Record<string, unknown>> };
      }[];
      const stores2 = config?.config.stores ?? {};
      await (
        ctx.db as unknown as {
          insert(t: string, d: Record<string, unknown>): Promise<string>;
        }
      ).insert("config", {
        hash: "mutable-then",
        config: {
          ...config?.config,
          hash: "mutable-then",
          stores: {
            ...stores2,
            files: { ...stores2.files, immutable: false },
          },
        },
        updatedAt: 0,
      });
    });
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    await advance(DAY + HOUR);
    expect(await row(id)).toBeNull();
    expect(await rows("retiredKeys")).toMatchObject([{ key: "late.png" }]);
  });
});
