/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../../test/app/script.js";
import { minio, NOW, setup } from "../../../test/harness.js";
import { createFakeAdapter } from "../../providers/fake.js";
import { registerAdapter, resetAdapters } from "../../providers/registry.js";
import { ObjectsError } from "../../shared/types.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  resetAdapters();
});

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const OTHER = "http://127.0.0.1:9100";

/**
 * Three stores: `files` and `backup` on one provider (one fake, one
 * endpoint, one access key), `other` on a second provider (its own fake).
 */
function twoProviders(other: Record<string, unknown> = {}) {
  const h = setup({
    files: { ...minio, keyPrefix: "a/" },
    backup: { ...minio, bucket: "bkt2", keyPrefix: "b/" },
    other: { ...minio, endpoint: OTHER, ...other },
  });
  const far = createFakeAdapter();
  registerAdapter("s3", far, { endpoint: OTHER });
  /** A ready object in `files` the register (and the fake's HEAD) says is `size` bytes. */
  const big = async (size: number, body = "abcdefgh") => {
    const made = await h.ready({}, body);
    await h.inComponent((ctx) => ctx.db.patch(made.id, { size }));
    const obj = h.fake.objects.get(made.key);
    if (obj) obj.size = size;
    return made;
  };
  /**
   * Makes part `n` of the far side's multipart uploads fail once, and
   * returns a runner that drives the job until it has, stopping short of
   * the retry (at least half a second away).
   */
  const failPartOnce = (n: number) => {
    let failed = false;
    const uploadPart = far.uploadPart.bind(far);
    far.uploadPart = async (ctx, key, uploadId, part, body, length) => {
      if (part === n && !failed) {
        failed = true;
        throw new ObjectsError(
          "PROVIDER",
          "InternalError (HTTP 500)",
          undefined,
          { status: 500 },
        );
      }
      return uploadPart(ctx, key, uploadId, part, body, length);
    };
    return async () => {
      for (let i = 0; i < 1000 && !failed; i++) {
        await h.settle(10);
        vi.advanceTimersByTime(10);
      }
      await h.settle(100);
    };
  };
  /** The far side's joins report the size the source stands for. */
  const joinAs = (size: number) => {
    const complete = far.completeMultipart.bind(far);
    far.completeMultipart = async (ctx, key, uploadId, parts) => {
      const r = await complete(ctx, key, uploadId, parts);
      const obj = far.objects.get(key);
      if (obj) obj.size = size;
      return r;
    };
  };
  return { ...h, far, big, failPartOnce, joinAs };
}

describe("streamCopy", () => {
  test("a same-provider copy uses copy, not get/put", async () => {
    const { t, fake, objects, ready, row, rows, settle } = twoProviders();
    const { id } = await ready({}, "hello");
    const get = vi.spyOn(fake, "get");
    const put = vi.spyOn(fake, "put");
    const copy = vi.spyOn(fake, "copy");
    const jobId = await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "backup" } }),
    );
    await settle();
    expect(copy).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    const copyRow = (await rows("objects")).find((r) => r._id !== id);
    expect(copyRow).toMatchObject({
      store: "backup",
      key: `b/${copyRow?._id}`,
      status: "ready",
      size: 5,
      origin: "copy",
    });
    expect(await row(id)).toMatchObject({ status: "ready", store: "files" });
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      kind: "copy",
      status: "done",
      progress: { objects: 1, bytes: 5, failed: 0 },
    });
  });

  test("a cross-provider copy up to streamCopyMax streams one GET into one PUT", async () => {
    const { t, fake, far, objects, ready, rows, settle } = twoProviders();
    const { id } = await ready({}, "hello");
    const put = vi.spyOn(far, "put");
    const multipart = vi.spyOn(far, "createMultipart");
    await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "other" } }),
    );
    await settle();
    expect(put).toHaveBeenCalledTimes(1);
    expect(multipart).not.toHaveBeenCalled();
    const copyRow = (await rows("objects")).find((r) => r._id !== id);
    expect(copyRow).toMatchObject({ store: "other", status: "ready" });
    expect(far.objects.get(copyRow?.key as string)?.body).toEqual(
      fake.objects.get(`a/${id}`)?.body,
    );
  });

  test("a 2 GiB cross-provider copy with streamCopyMax 1 GiB and 16 MiB parts uses multipart", async () => {
    const { t, far, objects, big, rows, settle } = twoProviders({
      streamCopyMax: "1 GiB",
      partSize: "16 MiB",
    });
    const { id } = await big(2 * GiB);
    const put = vi.spyOn(far, "put");
    const create = vi.spyOn(far, "createMultipart");
    const part = vi.spyOn(far, "uploadPart");
    // The fake can't hold 2 GiB: the joined object reports the size it stands for.
    const complete = far.completeMultipart.bind(far);
    far.completeMultipart = async (ctx, key, uploadId, parts) => {
      const r = await complete(ctx, key, uploadId, parts);
      const obj = far.objects.get(key);
      if (obj) obj.size = 2 * GiB;
      return r;
    };
    const jobId = await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "other" } }),
    );
    await settle();
    expect(put).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(part).toHaveBeenCalledTimes(128);
    expect(part.mock.calls.map((c) => c[3])).toEqual(
      Array.from({ length: 128 }, (_, i) => i + 1),
    );
    // Every part but the last streamed a 16 MiB range.
    expect(part.mock.calls[0]?.[5]).toBe(16 * MiB);
    const copyRow = (await rows("objects")).find((r) => r._id !== id);
    expect(copyRow).toMatchObject({
      store: "other",
      status: "ready",
      size: 2 * GiB,
    });
    expect(copyRow?.uploadId).toBeUndefined();
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 1, bytes: 2 * GiB, failed: 0 },
    });
  }, 60_000);

  test("cross-provider multipart copy resumes after a failed step", async () => {
    const { t, far, objects, big, rows, settle, inComponent } = twoProviders({
      streamCopyMax: "5 MiB",
      partSize: "5 MiB",
    });
    const { id } = await big(20 * MiB);
    const sent: number[] = [];
    const uploadPart = far.uploadPart.bind(far);
    let failed = false;
    far.uploadPart = async (ctx, key, uploadId, n, body, length) => {
      sent.push(n);
      if (n === 3 && !failed) {
        failed = true;
        throw new ObjectsError(
          "PROVIDER",
          "InternalError (HTTP 500)",
          undefined,
          {
            status: 500,
          },
        );
      }
      return uploadPart(ctx, key, uploadId, n, body, length);
    };
    const complete = far.completeMultipart.bind(far);
    const joined: { partNumber: number; etag: string }[][] = [];
    far.completeMultipart = async (ctx, key, uploadId, parts) => {
      joined.push(parts);
      const r = await complete(ctx, key, uploadId, parts);
      const obj = far.objects.get(key);
      if (obj) obj.size = 20 * MiB;
      return r;
    };
    const jobId = await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "other" } }),
    );
    // Run until part 3 has failed, then stop short of its retry (at least
    // half a second away): progress is readable mid-run.
    for (let i = 0; i < 1000 && !failed; i++) {
      await settle(10);
      vi.advanceTimersByTime(10);
    }
    await settle(100);
    expect(sent).toEqual([1, 2, 3]);
    const mid = await t.run((ctx) => objects.job(ctx, jobId));
    expect(mid).toMatchObject({
      status: "running",
      progress: { objects: 0, bytes: 10 * MiB, failed: 0 },
    });
    const [item] = await inComponent<{ etags: string[]; nextPart: number }[]>(
      (ctx) => ctx.db.query("jobItems").collect() as never,
    );
    expect(item).toMatchObject({ nextPart: 3 });
    expect(item?.etags).toHaveLength(2);

    await settle();
    // Parts 1 and 2 were not sent again; part 3 was retried.
    expect(sent).toEqual([1, 2, 3, 3, 4]);
    expect(joined).toHaveLength(1);
    expect(joined[0]?.map((p) => p.partNumber)).toEqual([1, 2, 3, 4]);
    expect(joined[0]?.every((p) => p.etag !== "")).toBe(true);
    const copyRow = (await rows("objects")).find((r) => r._id !== id);
    expect(copyRow).toMatchObject({ status: "ready", size: 20 * MiB });
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 1, bytes: 20 * MiB, failed: 0 },
    });
  });

  test("a same-provider copy keeps the store's cacheControl and the object's disposition", async () => {
    const h = setup({
      files: { ...minio, keyPrefix: "a/" },
      backup: {
        ...minio,
        bucket: "bkt2",
        keyPrefix: "b/",
        cacheControl: "public, max-age=60",
      },
    });
    const { id } = await h.ready(
      { contentDisposition: 'attachment; filename="cat.png"' },
      "hello",
    );
    const copy = vi.spyOn(h.fake, "copy");
    await h.t.run((ctx) =>
      h.objects.copy(ctx, { from: id, to: { store: "backup" } }),
    );
    await h.settle();
    expect(copy).toHaveBeenCalledTimes(1);
    const dest = (await h.rows("objects")).find((r) => r._id !== id);
    expect(dest).toMatchObject({ status: "ready" });
    expect(h.fake.objects.get(dest?.key as string)).toMatchObject({
      contentType: "image/png",
      cacheControl: "public, max-age=60",
      contentDisposition: 'attachment; filename="cat.png"',
    });
  });

  test("a source replaced between parts fails the copy, and the destination is cleaned", async () => {
    const { t, fake, far, objects, big, rows, settle, joinAs } = twoProviders({
      streamCopyMax: "5 MiB",
      partSize: "5 MiB",
    });
    const { id, key } = await big(20 * MiB);
    joinAs(20 * MiB);
    // The source is overwritten in place once part 2 has landed.
    const uploadPart = far.uploadPart.bind(far);
    far.uploadPart = async (ctx, k, uploadId, n, body, length) => {
      const etag = await uploadPart(ctx, k, uploadId, n, body, length);
      const src = fake.objects.get(key);
      if (n === 2 && src) {
        fake.objects.set(key, {
          ...src,
          body: new Uint8Array(3),
          etag: '"v2"',
        });
      }
      return etag;
    };
    const jobId = await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "other" } }),
    );
    await settle();
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/source changed during the copy/),
      progress: { objects: 0, failed: 1 },
    });
    const dest = (await rows("objects")).find((r) => r._id !== id);
    expect(dest).toMatchObject({ status: "failed" });
    // The open multipart was aborted and nothing was joined.
    expect(far.uploads.size).toBe(0);
    expect([...far.objects.keys()]).toEqual([]);
  });

  test("a copy whose destination key another object took is failed, not done", async () => {
    const { t, objects, big, rows, settle, inComponent, failPartOnce, joinAs } =
      twoProviders({ streamCopyMax: "5 MiB", partSize: "5 MiB" });
    const { id } = await big(20 * MiB);
    joinAs(20 * MiB);
    const runToFailure = failPartOnce(3);
    const jobId = await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "other" } }),
    );
    await runToFailure();
    const dest = (await rows("objects")).find(
      (r) => r._id !== id && r.store === "other",
    );
    await inComponent(async (ctx) => {
      const db = ctx.db as unknown as {
        insert(table: string, doc: Record<string, unknown>): Promise<string>;
      };
      const { _id, _creationTime, ...doc } = dest as Record<string, unknown>;
      await db.insert("objects", { ...doc, status: "ready", size: 1 });
    });
    await settle();
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "failed",
      progress: { objects: 0, failed: 1 },
    });
    expect(await rows("jobItems")).toMatchObject([
      { status: "failed", error: expect.stringMatching(/held by another/) },
    ]);
  });

  for (const kind of ["move", "copy"] as const) {
    test(`a ${kind} during which a content type change completes fails its item, the type unmixed`, async () => {
      const h = twoProviders();
      const { t, fake, far, objects, ready, row, rows, settle } = h;
      const { id, key } = await ready({ contentType: "image/png" }, "hello");
      // The destination's HEAD after the write fails once: the item waits
      // on its retry while the type change runs to the end.
      far.fail(
        "head",
        1,
        new ObjectsError("PROVIDER", "InternalError (HTTP 500)", undefined, {
          status: 500,
        }),
      );
      const heads = vi.spyOn(far, "head");
      const jobId = await t.run((ctx) =>
        kind === "move"
          ? objects.move(ctx, { from: id, to: { store: "other" } })
          : objects.copy(ctx, { from: id, to: { store: "other" } }),
      );
      for (let i = 0; i < 1000 && heads.mock.calls.length === 0; i++) {
        await settle(10);
        vi.advanceTimersByTime(10);
      }
      await t.run((ctx) =>
        objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
      );
      await settle();
      // The change completed: same bytes, so the same etag, and no marker.
      const src = await row(id);
      expect(src).toMatchObject({ contentType: "image/webp", store: "files" });
      expect(src?.retyping).toBeUndefined();
      expect(fake.objects.get(key)?.contentType).toBe("image/webp");
      expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
        status: "failed",
        progress: { objects: 0, failed: 1 },
      });
      expect(await rows("jobItems")).toMatchObject([
        {
          status: "failed",
          error:
            kind === "move"
              ? "the object changed while it was moved"
              : "the source changed during the copy",
        },
      ]);
      const dest = (await rows("objects")).find((r) => r.store === "other");
      expect(dest).toMatchObject({ status: "failed" });
    });
  }

  test("a move whose source changed between its first and last step is not repointed", async () => {
    for (const change of ["etag", "replacement", "type"] as const) {
      resetAdapters();
      const h = twoProviders({ streamCopyMax: "5 MiB", partSize: "5 MiB" });
      const { id, key } = await h.big(20 * MiB);
      h.joinAs(20 * MiB);
      const runToFailure = h.failPartOnce(3);
      await h.t.run((ctx) =>
        h.objects.move(ctx, { from: id, to: { store: "other" } }),
      );
      await runToFailure();
      if (change === "etag") {
        await h.inComponent((ctx) => ctx.db.patch(id, { etag: '"other"' }));
      } else if (change === "replacement") {
        await h.t.run((ctx) =>
          h.objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
        );
      } else {
        // A content type change still retrying when the move finishes.
        h.fake.fail(
          "copy",
          4,
          new ObjectsError("PROVIDER", "InternalError", undefined, {
            status: 500,
          }),
        );
        await h.t.run((ctx) =>
          h.objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
        );
      }
      await h.settle();
      expect(await h.rows("jobItems")).toMatchObject([
        {
          status: "failed",
          error: "the object changed while it was moved",
        },
      ]);
      expect(await h.row(id)).toMatchObject({ store: "files", key });
      expect(h.fake.objects.has(key)).toBe(true);
      const dest = (await h.rows("objects")).find((r) => r.store === "other");
      expect(dest).toMatchObject({ status: "failed" });
      expect([...h.far.objects.keys()]).toEqual([]);
    }
  });
});

describe("streamCopy to an exact key", () => {
  test("a same-provider key copy is one server copy to the key, pinned to the source's etag", async () => {
    const { t, fake, objects, ready, row, settle } = twoProviders();
    const { id } = await ready({}, "hello");
    const etag = (await row(id))?.etag;
    const copy = vi.spyOn(fake, "copy");
    await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "backup", key: "b/k" } }),
    );
    await settle();
    expect(copy).toHaveBeenCalledTimes(1);
    expect(copy.mock.calls[0]?.[2]).toBe("b/k");
    expect(copy.mock.calls[0]?.[3]).toMatchObject({
      ifMatch: etag,
      contentType: "image/png",
    });
    expect(fake.objects.has("b/k")).toBe(true);
  });

  test("past 5 GiB a same-provider key copy joins server-side part copies", async () => {
    const h = setup({
      files: { ...minio, keyPrefix: "a/" },
      backup: { ...minio, bucket: "bkt2", keyPrefix: "b/", partSize: "1 GiB" },
    });
    const made = await h.ready({}, "abcdefgh");
    const size = 6 * GiB;
    await h.inComponent((ctx) => ctx.db.patch(made.id, { size }));
    const src = h.fake.objects.get(made.key);
    if (src) src.size = size;
    const complete = h.fake.completeMultipart.bind(h.fake);
    h.fake.completeMultipart = async (ctx, key, uploadId, parts) => {
      const r = await complete(ctx, key, uploadId, parts);
      const obj = h.fake.objects.get(key);
      if (obj) obj.size = size;
      return r;
    };
    const etag = (await h.row(made.id))?.etag;
    const partCopy = vi.spyOn(h.fake, "uploadPartCopy");
    const copy = vi.spyOn(h.fake, "copy");
    const create = vi.spyOn(h.fake, "createMultipart");
    await h.t.run((ctx) =>
      h.objects.copy(ctx, {
        from: made.id,
        to: { store: "backup", key: "b/big", contentType: "video/mp4" },
      }),
    );
    await h.settle();
    expect(copy).not.toHaveBeenCalled();
    expect(create.mock.calls[0]?.[1]).toBe("b/big");
    expect(create.mock.calls[0]?.[2]).toMatchObject({
      contentType: "video/mp4",
    });
    expect(partCopy).toHaveBeenCalledTimes(6);
    expect(partCopy.mock.calls.every((c) => c[6]?.ifMatch === etag)).toBe(true);
    expect(
      (await h.rows("objects")).find((r) => r.store === "backup"),
    ).toMatchObject({
      key: "b/big",
      status: "ready",
      size,
      contentType: "video/mp4",
    });
  });

  test("a cross-provider key copy streams to the key with the new type, reads pinned", async () => {
    const { t, fake, far, objects, ready, row, settle } = twoProviders();
    const { id } = await ready({}, "hello");
    const etag = (await row(id))?.etag;
    const get = vi.spyOn(fake, "get");
    const put = vi.spyOn(far, "put");
    await t.run((ctx) =>
      objects.copy(ctx, {
        from: id,
        to: { store: "other", key: "k", contentType: "image/webp" },
      }),
    );
    await settle();
    expect(get.mock.calls[0]?.[2]).toMatchObject({ ifMatch: etag });
    expect(put.mock.calls[0]?.[1]).toBe("k");
    expect(put.mock.calls[0]?.[3]).toMatchObject({
      contentType: "image/webp",
    });
    expect(far.objects.get("k")?.contentType).toBe("image/webp");
  });

  test("a cross-provider key copy of a type-less source writes no type", async () => {
    const { t, far, objects, ready, inComponent, rows, settle } =
      twoProviders();
    const { id } = await ready({}, "hello");
    await inComponent((ctx) => ctx.db.patch(id, { contentType: undefined }));
    const put = vi.spyOn(far, "put");
    await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "other", key: "raw" } }),
    );
    await settle();
    expect(put.mock.calls[0]?.[3]?.contentType).toBeUndefined();
    const dest = (await rows("objects")).find((r) => r.store === "other");
    expect(dest).toMatchObject({ key: "raw", status: "ready" });
    expect(dest?.contentType).toBeUndefined();
  });

  test("past streamCopyMax a cross-provider key copy goes multipart to the key", async () => {
    const { t, far, objects, big, rows, settle, joinAs } = twoProviders({
      streamCopyMax: "5 MiB",
      partSize: "5 MiB",
    });
    const { id } = await big(20 * MiB);
    joinAs(20 * MiB);
    const create = vi.spyOn(far, "createMultipart");
    await t.run((ctx) =>
      objects.copy(ctx, {
        from: id,
        to: { store: "other", key: "parts", contentType: "video/mp4" },
      }),
    );
    await settle();
    expect(create.mock.calls[0]?.[1]).toBe("parts");
    expect(create.mock.calls[0]?.[2]).toMatchObject({
      contentType: "video/mp4",
    });
    expect(
      (await rows("objects")).find((r) => r.store === "other"),
    ).toMatchObject({
      key: "parts",
      status: "ready",
      contentType: "video/mp4",
    });
  });

  test("a source replaced mid-copy fails the key copy and cleans only its destination", async () => {
    const { t, fake, far, objects, big, row, rows, settle, joinAs } =
      twoProviders({ streamCopyMax: "5 MiB", partSize: "5 MiB" });
    const { id, key } = await big(20 * MiB);
    joinAs(20 * MiB);
    const uploadPart = far.uploadPart.bind(far);
    far.uploadPart = async (ctx, k, uploadId, n, body, length) => {
      const etag = await uploadPart(ctx, k, uploadId, n, body, length);
      const src = fake.objects.get(key);
      if (n === 2 && src) {
        fake.objects.set(key, {
          ...src,
          body: new Uint8Array(3),
          etag: '"v2"',
        });
      }
      return etag;
    };
    const jobId = await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "other", key: "k" } }),
    );
    await settle();
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/source changed during the copy/),
    });
    expect(
      (await rows("objects")).find((r) => r.store === "other"),
    ).toMatchObject({ key: "k", status: "failed" });
    expect(far.uploads.size).toBe(0);
    expect([...far.objects.keys()]).toEqual([]);
    // The source is left alone.
    expect(await row(id)).toMatchObject({ status: "ready", key });
    expect(fake.objects.has(key)).toBe(true);
  });

  for (const [source, contentType] of [
    ["typed", "image/avif"],
    ["type-less", "image/avif"],
    ["type-less", undefined],
  ] as const) {
    test(`a key copy ${contentType === undefined ? "without" : "with"} a new type fails if a content type change on its ${source} source completes mid-copy`, async () => {
      const h = twoProviders();
      const { t, far, objects, ready, inComponent, row, rows, settle } = h;
      const { id } = await ready({ contentType: "image/png" }, "hello");
      if (source === "type-less") {
        await inComponent((ctx) =>
          ctx.db.patch(id, { contentType: undefined }),
        );
      }
      far.fail(
        "head",
        1,
        new ObjectsError("PROVIDER", "InternalError (HTTP 500)", undefined, {
          status: 500,
        }),
      );
      const heads = vi.spyOn(far, "head");
      const jobId = await t.run((ctx) =>
        objects.copy(ctx, {
          from: id,
          to: {
            store: "other",
            key: "k",
            ...(contentType === undefined ? {} : { contentType }),
          },
        }),
      );
      for (let i = 0; i < 1000 && heads.mock.calls.length === 0; i++) {
        await settle(10);
        vi.advanceTimersByTime(10);
      }
      await t.run((ctx) =>
        objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
      );
      await settle();
      expect(await row(id)).toMatchObject({ contentType: "image/webp" });
      expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
        status: "failed",
      });
      expect(await rows("jobItems")).toMatchObject([
        { status: "failed", error: "the source changed during the copy" },
      ]);
    });
  }
});

describe("a move's failures name the move", () => {
  for (const kind of ["copy", "move"] as const) {
    test(`a ${kind} whose source is replaced between parts fails with the ${kind}'s text`, async () => {
      const { t, fake, far, objects, big, rows, settle, joinAs } = twoProviders(
        { streamCopyMax: "5 MiB", partSize: "5 MiB" },
      );
      const { id, key } = await big(20 * MiB);
      joinAs(20 * MiB);
      const uploadPart = far.uploadPart.bind(far);
      far.uploadPart = async (ctx, k, uploadId, n, body, length) => {
        const etag = await uploadPart(ctx, k, uploadId, n, body, length);
        const src = fake.objects.get(key);
        if (n === 2 && src) {
          fake.objects.set(key, {
            ...src,
            body: new Uint8Array(3),
            etag: '"v2"',
          });
        }
        return etag;
      };
      await t.run((ctx) =>
        objects[kind](ctx, { from: id, to: { store: "other" } }),
      );
      await settle();
      const items = await rows("jobItems");
      expect(items).toMatchObject([
        { status: "failed", error: `the source changed during the ${kind}` },
      ]);
    });

    test(`a prefix ${kind} past a single-upload limit without multipart fails its item with the ${kind}'s text`, async () => {
      const h = setup({
        files: { ...minio, keyPrefix: "a/" },
        other: { ...minio, endpoint: OTHER },
      });
      const far = createFakeAdapter({
        capabilities: { multipart: false, maxSinglePut: 4 },
      });
      registerAdapter("s3", far, { endpoint: OTHER });
      await h.ready({ key: "a/p/x" }, "hello");
      await h.t.run((ctx) =>
        h.objects[kind](ctx, {
          from: { store: "files", prefix: "a/p/" },
          to: { store: "other" },
        }),
      );
      await h.settle();
      const items = await h.rows("jobItems");
      expect(items).toMatchObject([
        {
          status: "failed",
          error: `${kind === "copy" ? "copying" : "moving"} 5 bytes into store "other" (over its single-upload limit of 4) is not supported by this store (multipart)`,
        },
      ]);
    });
  }
});
