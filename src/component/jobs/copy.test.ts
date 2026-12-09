/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../../test/app/script.js";
import { minio, NOW, type Row, setup } from "../../../test/harness.js";
import { createFakeAdapter } from "../../providers/fake.js";
import { registerAdapter, resetAdapters } from "../../providers/registry.js";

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

const OTHER = "http://127.0.0.1:9100";
const text = (bytes: Uint8Array | undefined) =>
  bytes === undefined ? undefined : new TextDecoder().decode(bytes);

function stores(files: Record<string, unknown> = {}) {
  const h = setup({
    files: { ...minio, keyPrefix: "a/", ...files },
    backup: { ...minio, bucket: "bkt2", keyPrefix: "b/" },
    other: {
      ...minio,
      endpoint: OTHER,
      keyPrefix: "o/",
      quota: { perOwner: { bytes: 100 } },
    },
  });
  const far = createFakeAdapter();
  registerAdapter("s3", far, { endpoint: OTHER });
  return { ...h, far };
}

describe("copy and move", () => {
  test("copy of one object yields a second row with equal size", async () => {
    const { t, far, objects, ready, row, rows, settle } = stores();
    const { id } = await ready(
      { metadata: { title: "cat" }, contentType: "image/png" },
      "hello",
    );
    await t.run((ctx) =>
      objects.copy(ctx, {
        from: id,
        to: { store: "other" },
        owner: "user_2",
      }),
    );
    await settle();
    const all = await rows("objects");
    expect(all).toHaveLength(2);
    const copy = all.find((r) => r._id !== id) as Row;
    expect(copy).toMatchObject({
      store: "other",
      key: `o/${copy._id}`,
      status: "ready",
      origin: "copy",
      owner: "user_2",
      size: 5,
      contentType: "image/png",
      metadata: { title: "cat" },
    });
    expect(text(far.objects.get(copy.key as string)?.body)).toBe("hello");
    // The source is untouched.
    expect(await row(id)).toMatchObject({ status: "ready", store: "files" });
    // The destination's quota counts the copy, under its owner.
    expect(
      (await rows("usage")).filter((u) => u.store === "other"),
    ).toMatchObject([{ owner: "user_2", bytes: 5, count: 1 }]);
    expect(script.uploaded.at(-1)).toMatchObject({
      id: copy._id,
      store: "other",
      replaced: false,
    });
  });

  test("move keeps the id", async () => {
    const { t, fake, far, objects, ready, row, rows, settle, advance, upload } =
      stores({ quota: { perOwner: { bytes: 100 } } });
    const { id, key } = await ready({}, "hello");
    const jobId = await t.run((ctx) =>
      objects.move(ctx, {
        from: { store: "files", key },
        to: { store: "other", keyPrefix: "o/moved/" },
      }),
    );
    await settle();
    const moved = await row(id);
    expect(moved).toMatchObject({
      store: "other",
      key: `o/moved/${key}`,
      status: "ready",
      size: 5,
      origin: "upload",
    });
    expect(moved?.componentKey).toBeUndefined();
    expect(text(far.objects.get(`o/moved/${key}`)?.body)).toBe("hello");
    // The source is deleted: its bytes are gone, its key a tombstone.
    expect(fake.objects.has(key)).toBe(false);
    const left = (await rows("objects")).filter((r) => r._id !== id);
    expect(left).toMatchObject([
      { store: "files", key, status: "deleted", movedTo: id },
    ]);
    // The row left behind is the register's own: the app never sees it.
    const leftId = (left[0] as Row)._id;
    expect(await t.run((ctx) => objects.get(ctx, leftId as never))).toBeNull();
    // The id is the same, so links by id now point at the new store.
    expect(await t.run((ctx) => objects.downloadUrl(ctx, id))).toContain(
      `fake://get/o/moved/`,
    );
    expect(
      await t.run((ctx) => objects.getByKey(ctx, "files", key)),
    ).toBeNull();
    const listed = await t.run((ctx) =>
      objects.list(ctx, {
        owner: "user_1",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(listed.page.map((o) => o.id)).toEqual([id]);
    // Usage moved from the source store's scope to the destination's.
    const usage = await rows("usage");
    expect(usage.find((u) => u.store === "files")).toMatchObject({
      bytes: 0,
      count: 0,
    });
    expect(usage.find((u) => u.store === "other")).toMatchObject({
      bytes: 5,
      count: 1,
    });
    // No onDeleted: the object still exists.
    expect(script.deleted).toEqual([]);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      kind: "move",
      status: "done",
      progress: { objects: 1, bytes: 5, failed: 0 },
    });
    // The upload link signed for the old key may still write it: the key
    // is cleaned once more when that link expires.
    await upload(key, "late", "image/png");
    await advance(15 * 60_000);
    expect(fake.objects.has(key)).toBe(false);
    // Then the row left behind is purged: it is kept only for its strays.
    expect((await rows("objects")).map((r) => r._id)).toEqual([id]);
    expect(await rows("strayKeys")).toEqual([]);
  });

  test("a move whose source changed meanwhile fails and leaves the object alone", async () => {
    const { t, far, objects, ready, row, rows, settle } = stores();
    const { id, key } = await ready({}, "hello");
    await t.run((ctx) =>
      objects.move(ctx, { from: id, to: { store: "other" } }),
    );
    // Deleted before the job runs.
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(await row(id)).toMatchObject({
      store: "files",
      key,
      status: "deleted",
    });
    expect([...far.objects.keys()]).toEqual([]);
    expect(await rows("jobItems")).toMatchObject([{ status: "missing" }]);
  });

  test("a prefix copy of 250 objects runs in 3 pages and reports objects: 250", async () => {
    const { t, fake, objects, ready, rows, settle, inComponent } = stores();
    await ready({ key: "a/day/000" }, "x");
    const template = (await rows("objects"))[0] as Row;
    await inComponent(async (ctx) => {
      const db = ctx.db as unknown as {
        insert(table: string, doc: Record<string, unknown>): Promise<string>;
      };
      for (let i = 1; i < 250; i++) {
        const { _id, _creationTime, ...doc } = template;
        await db.insert("objects", {
          ...doc,
          key: `a/day/${String(i).padStart(3, "0")}`,
        });
      }
    });
    for (let i = 1; i < 250; i++) {
      await fake.put({}, `a/day/${String(i).padStart(3, "0")}`, "x", {
        contentLength: 1,
        contentType: "image/png",
      });
    }
    // Outside the prefix: not copied.
    await ready({ key: "a/night/000" }, "y");
    const jobId = await t.run((ctx) =>
      objects.copy(ctx, {
        from: { store: "files", prefix: "a/day/" },
        to: { store: "backup", keyPrefix: "b/day/" },
      }),
    );
    await settle();
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 250, bytes: 250, failed: 0 },
    });
    const pages = await inComponent<Row[]>((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    expect(pages.filter((f) => f.name === "jobs/copy:page")).toHaveLength(3);
    const copies = (await rows("objects")).filter((r) => r.store === "backup");
    expect(copies).toHaveLength(250);
    expect(copies.every((r) => r.status === "ready")).toBe(true);
    expect(fake.objects.has("b/day/249")).toBe(true);
    expect(fake.objects.has("b/day/000")).toBe(true);
    expect(fake.objects.has("b/night/000")).toBe(false);
  }, 120_000);

  test("a prefix copy or move takes only its tenant's objects (none: only tenantless ones)", async () => {
    const { t, objects, ready, row, rows, settle } = stores();
    const mine = await ready({ key: "a/p/1", tenant: "org_1" }, "x");
    const none = await ready({ key: "a/p/2" }, "y");
    const theirs = await ready({ key: "a/p/3", tenant: "org_2" }, "z");
    await t.run((ctx) =>
      objects.copy(ctx, {
        from: { store: "files", prefix: "a/p/", tenant: "org_1" },
        to: { store: "backup", keyPrefix: "b/p/" },
      }),
    );
    await settle();
    const copied = () =>
      rows("objects").then((all) =>
        all
          .filter((r) => r.store === "backup")
          .map((r) => [r.key, r.tenant])
          .sort(),
      );
    expect(await copied()).toEqual([["b/p/1", "org_1"]]);
    await t.run((ctx) =>
      objects.move(ctx, {
        from: { store: "files", prefix: "a/p/" },
        to: { store: "backup", keyPrefix: "b/q/" },
      }),
    );
    await settle();
    expect(await copied()).toEqual([
      ["b/p/1", "org_1"],
      ["b/q/2", undefined],
    ]);
    expect(await row(none.id)).toMatchObject({ store: "backup", key: "b/q/2" });
    expect(await row(mine.id)).toMatchObject({ store: "files", key: "a/p/1" });
    expect(await row(theirs.id)).toMatchObject({
      store: "files",
      key: "a/p/3",
    });
  });

  test("a copy whose key is taken fails that item and the job carries on", async () => {
    const { t, objects, ready, rows, settle } = stores();
    await ready({ key: "a/1" }, "one");
    await ready({ key: "a/2" }, "two");
    // Someone already holds the first destination key.
    await t.run(async (ctx) => {
      await objects.createUpload(ctx, {
        store: "backup",
        owner: "user_1",
        key: "b/1",
        contentType: "image/png",
        size: 1,
      });
    });
    const jobId = await t.run((ctx) =>
      objects.copy(ctx, {
        from: { store: "files", prefix: "a/" },
        to: { store: "backup", keyPrefix: "b/" },
      }),
    );
    await settle();
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 1, failed: 1 },
    });
    const failed = await t.run((ctx) =>
      objects.jobItems(ctx, jobId, {
        status: "failed",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(failed.page).toMatchObject([
      { key: "a/1", error: expect.stringMatching(/already registered/) },
    ]);
    expect(
      (await rows("objects")).filter(
        (r) => r.store === "backup" && r.status === "ready",
      ),
    ).toMatchObject([{ key: "b/2" }]);
  });

  test("strays a moved object owed go with the row left behind, which is purged once they are cleaned", async () => {
    const { t, fake, far, objects, ready, row, rows, settle, advance, upload } =
      stores();
    const { id, key: first } = await ready({}, "one");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const next = ((await row(id))?.replacing as { key: string } | undefined)
      ?.key as string;
    await upload(next, "two", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    // The first key waits for its upload link to expire.
    expect((await row(id))?.strays).toMatchObject([{ key: first }]);
    await upload(first, "late", "image/png");

    await t.run((ctx) =>
      objects.move(ctx, { from: id, to: { store: "other" } }),
    );
    await settle();
    expect(await row(id)).toMatchObject({ store: "other", status: "ready" });
    expect((await row(id))?.strays).toBeUndefined();
    const left = (await rows("objects")).find((r) => r._id !== id) as Row;
    expect(left).toMatchObject({ movedTo: id, store: "files", key: next });
    // The inherited stray, and the left key's own late-link stray.
    expect(left.strays).toMatchObject([{ key: first }, { key: next }]);
    expect(fake.objects.has(first)).toBe(true);

    await advance(15 * 60_000);
    expect(fake.objects.has(first)).toBe(false);
    expect(fake.objects.has(next)).toBe(false);
    expect((await rows("objects")).map((r) => r._id)).toEqual([id]);
    expect(await rows("strayKeys")).toEqual([]);
    expect([...far.objects.keys()]).toHaveLength(1);
    expect(script.deleted).toEqual([]);
  });

  test("a single-object copy a destination can't take is refused at the call", async () => {
    const h = setup({
      files: { ...minio, keyPrefix: "a/" },
      media: { provider: "convex" },
    });
    const { id } = await h.ready({}, "hello");
    // 3 GiB, over Convex storage's single upload, which has no multipart.
    await h.inComponent((ctx) =>
      ctx.db.patch(id, { size: 3 * 1024 * 1024 * 1024 }),
    );
    await expect(
      h.t.run((ctx) =>
        h.objects.copy(ctx, { from: id, to: { store: "media" } }),
      ),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "multipart" },
    });
    await expect(
      h.t.run((ctx) =>
        h.objects.move(ctx, { from: id, to: { store: "media" } }),
      ),
    ).rejects.toMatchObject({ data: { code: "CAPABILITY" } });
    expect(await h.rows("jobs")).toEqual([]);
  });

  test("a same-store prefix copy is refused only when its keys would be read again", async () => {
    const { t, objects } = stores();
    // Component keys (`a/<id>`) never fall under `a/day/`: allowed.
    await t.run((ctx) =>
      objects.copy(ctx, {
        from: { store: "files", prefix: "a/day/" },
        to: { store: "files" },
      }),
    );
    // `a/` + the rest of `a/day/day/z` is `a/day/z`, under the source range.
    await expect(
      t.run((ctx) =>
        objects.copy(ctx, {
          from: { store: "files", prefix: "a/day/" },
          to: { store: "files", keyPrefix: "a/" },
        }),
      ),
    ).rejects.toThrow(/source prefix/);
    // Under the source prefix itself: refused.
    await expect(
      t.run((ctx) =>
        objects.copy(ctx, {
          from: { store: "files", prefix: "a/" },
          to: { store: "files", keyPrefix: "a/copy/" },
        }),
      ),
    ).rejects.toThrow(/source prefix/);
    // Beside it: allowed.
    await t.run((ctx) =>
      objects.copy(ctx, {
        from: { store: "files", prefix: "a/day/" },
        to: { store: "files", keyPrefix: "a/night/" },
      }),
    );
  });
});
