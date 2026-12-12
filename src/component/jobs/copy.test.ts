/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../../test/app/script.js";
import { minio, NOW, type Row, setup } from "../../../test/harness.js";
import { createFakeAdapter } from "../../providers/fake.js";
import { registerAdapter, resetAdapters } from "../../providers/registry.js";
import type { ObjectId } from "../../shared/types.js";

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
const realSetTimeout = globalThis.setTimeout;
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

  test("a prefix copy or move takes a key with U+10FFFF right after the prefix", async () => {
    const { t, fake, objects, ready, row, settle } = stores();
    const edge = await ready({ key: "a/p/\u{10FFFF}x" }, "x");
    await ready({ key: "a/p0" }, "y");
    const jobId = await t.run((ctx) =>
      objects.copy(ctx, {
        from: { store: "files", prefix: "a/p/" },
        to: { store: "backup", keyPrefix: "b/p/" },
      }),
    );
    await settle();
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 1 },
    });
    expect(fake.objects.has("b/p/\u{10FFFF}x")).toBe(true);
    await t.run((ctx) =>
      objects.move(ctx, {
        from: { store: "files", prefix: "a/p/" },
        to: { store: "backup", keyPrefix: "b/q/" },
      }),
    );
    await settle();
    expect(await row(edge.id)).toMatchObject({
      store: "backup",
      key: "b/q/\u{10FFFF}x",
    });
  });

  test.each([
    ["copy", "copied"],
    ["copy", "refused"],
    ["move", "refused"],
  ] as const)(
    "a prefix %s takes an object renamed into its unread range once (first item %s)",
    async (kind, first) => {
      const { t, fake, objects, ready, row, rows, settle, inComponent } =
        stores();
      const renamed = await ready({ key: "a/p/000" }, "x");
      // The first item fails at once if its destination key is taken.
      if (first === "refused") await ready({ store: "backup", key: "b/p/000" });
      const template = (await rows("objects"))[0] as Row;
      // 101 objects: the copy reads them in two pages (100 a page).
      await inComponent(async (ctx) => {
        const db = ctx.db as unknown as {
          insert(table: string, doc: Record<string, unknown>): Promise<string>;
        };
        for (let i = 1; i <= 100; i++) {
          const { _id, _creationTime, ...doc } = template;
          await db.insert("objects", {
            ...doc,
            key: `a/p/${String(i).padStart(3, "0")}`,
          });
        }
      });
      for (let i = 1; i <= 100; i++) {
        await fake.put({}, `a/p/${String(i).padStart(3, "0")}`, "x", {
          contentLength: 1,
          contentType: "image/png",
        });
      }
      // `files` and `backup` share the fake, so each item is a server copy
      // (`fake.copy`), which the gate below holds.
      // While the first page's last object is being transferred (the first
      // object's item long settled), the app renames the first object to a
      // key the job has not read yet, and the rename finishes.
      const copy = fake.copy.bind(fake);
      let reached = false;
      let go = () => {};
      const gate = new Promise<void>((r) => {
        go = r;
      });
      vi.spyOn(fake, "copy").mockImplementation(async (actx, from, to, o) => {
        if (from === "a/p/099") {
          reached = true;
          await gate;
        }
        return copy(actx, from, to, o);
      });
      const drive = async (done: () => Promise<boolean>) => {
        for (let i = 0; i < 2000 && !(await done()); i++) {
          await vi.advanceTimersByTimeAsync(10);
          await new Promise((r) => realSetTimeout(r, 0));
        }
        expect(await done()).toBe(true);
      };
      const jobId = await t.run((ctx) =>
        objects[kind](ctx, {
          from: { store: "files", prefix: "a/p/" },
          to: { store: "backup", keyPrefix: "b/p/" },
        }),
      );
      await drive(async () => reached);
      const firstItems = (await rows("jobItems")).filter(
        (i) => i.jobId === jobId && i.objectId === renamed.id,
      );
      expect(firstItems).toMatchObject([
        { status: first === "copied" ? "done" : "failed" },
      ]);
      await t.run((ctx) =>
        objects.move(ctx, {
          from: renamed.id,
          to: { store: "files", key: "a/p/zzz" },
        }),
      );
      await drive(async () => (await row(renamed.id))?.key === "a/p/zzz");
      go();
      await settle();
      // Taken once: read again under its new key, it is left alone.
      expect(await row(renamed.id)).toMatchObject({
        store: "files",
        key: "a/p/zzz",
      });
      const items = (await rows("jobItems")).filter(
        (i) => i.jobId === jobId && i.objectId === renamed.id,
      );
      expect(items).toHaveLength(1);
      expect(fake.objects.has("b/p/zzz")).toBe(false);
    },
    120_000,
  );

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

  test("a source prefix or a destination keyPrefix with a lone surrogate is KEY_INVALID, with no job", async () => {
    const { t, objects, ready, rows } = stores();
    const { id } = await ready({ key: "a/x" }, "x");
    const jobsBefore = (await rows("jobs")).length;
    for (const [verb, call] of [
      ["copy", objects.copy.bind(objects)],
      ["move", objects.move.bind(objects)],
    ] as const) {
      // The source prefix needn't be under the store's keyPrefix, so ""
      // and "\uD800" alike reach the register's range.
      for (const prefix of ["a/\uD800", "\uDC00"]) {
        await expect(
          t.run((ctx) =>
            call(ctx, {
              from: { store: "files", prefix },
              to: { store: "backup" },
            }),
          ),
          `${verb} from ${JSON.stringify(prefix)}`,
        ).rejects.toMatchObject({
          data: {
            code: "KEY_INVALID",
            message:
              "invalid prefix: not well-formed Unicode (a lone surrogate)",
          },
        });
      }
      for (const from of [{ store: "files", prefix: "a/" }, id]) {
        await expect(
          t.run((ctx) =>
            call(ctx, { from, to: { store: "backup", keyPrefix: "b/\uD83D" } }),
          ),
          `${verb} to a keyPrefix`,
        ).rejects.toMatchObject({
          data: {
            code: "KEY_INVALID",
            message:
              "invalid key prefix: not well-formed Unicode (a lone surrogate)",
          },
        });
      }
    }
    expect(await rows("jobs")).toHaveLength(jobsBefore);
  });
});

describe("copy to an exact key", () => {
  /** Stores for key copies: one provider for `files`, `backup`, `pics`, `cdn`, `small`; `other` on a second. */
  function keyed(farCaps: Record<string, unknown> = {}) {
    const h = setup({
      files: { ...minio, keyPrefix: "a/" },
      backup: { ...minio, bucket: "bkt2", keyPrefix: "b/" },
      other: {
        ...minio,
        endpoint: OTHER,
        keyPrefix: "o/",
        quota: { perOwner: { bytes: 100 } },
      },
      pics: { ...minio, bucket: "bkt3", keyPrefix: "p/", accept: ["image/*"] },
      cdn: {
        ...minio,
        bucket: "bkt4",
        keyPrefix: "c/",
        cacheControl: "public, max-age=31536000, immutable",
        immutable: true,
      },
      small: { ...minio, bucket: "bkt5", keyPrefix: "s/", maxSize: 3 },
      media: { provider: "convex" },
    });
    const far = createFakeAdapter({ capabilities: farCaps });
    registerAdapter("s3", far, { endpoint: OTHER });
    /** A ready object in `files` with no content type (as a plain upload that stored none). */
    const typeless = async (body = "hello", input = {}) => {
      const made = await h.ready(input, body);
      await h.inComponent((ctx) =>
        ctx.db.patch(made.id, { contentType: undefined }),
      );
      return made;
    };
    /** Every row the refusals must leave alone: no job, no item, no new object, no usage moved. */
    const snapshot = async () => ({
      jobs: await h.rows("jobs"),
      items: await h.rows("jobItems"),
      objects: (await h.rows("objects")).map((r) => r._id).sort(),
      usage: await h.rows("usage"),
    });
    return { ...h, far, typeless, snapshot };
  }

  test("the copy lands at exactly key, in the source's tenant, owned and described as the source", async () => {
    const { t, fake, objects, ready, row, rows, settle } = keyed();
    const { id } = await ready(
      {
        tenant: "org_1",
        metadata: { title: "cat" },
        contentType: "image/png",
      },
      "hello",
    );
    const jobId = await t.run((ctx) =>
      objects.copy(ctx, {
        from: id,
        to: { store: "backup", key: "b/exact/cat.png" },
      }),
    );
    // Registered at the call: the key is the copy's before any step runs.
    const pending = (await rows("objects")).find((r) => r._id !== id) as Row;
    expect(pending).toMatchObject({
      store: "backup",
      key: "b/exact/cat.png",
      status: "pending",
      origin: "copy",
      completedBy: "app",
      tenant: "org_1",
    });
    expect(await rows("jobItems")).toMatchObject([
      { destId: pending._id, destKey: "b/exact/cat.png", status: "queued" },
    ]);
    await settle();
    expect(await row(pending._id)).toMatchObject({
      store: "backup",
      key: "b/exact/cat.png",
      status: "ready",
      origin: "copy",
      owner: "user_1",
      tenant: "org_1",
      size: 5,
      contentType: "image/png",
      metadata: { title: "cat" },
    });
    expect(text(fake.objects.get("b/exact/cat.png")?.body)).toBe("hello");
    expect(await row(id)).toMatchObject({ status: "ready", store: "files" });
    expect(script.uploaded.at(-1)).toMatchObject({
      id: pending._id,
      store: "backup",
      contentType: "image/png",
      replaced: false,
    });
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 1, bytes: 5, failed: 0 },
    });
  });

  test("owner sets the copy's owner, and its quota is reserved at the call", async () => {
    const { t, objects, ready, rows, settle } = keyed();
    const { id } = await ready({}, "hello");
    await t.run((ctx) =>
      objects.copy(ctx, {
        from: id,
        to: { store: "other", key: "o/mine" },
        owner: "user_2",
      }),
    );
    expect(
      (await rows("usage")).filter((u) => u.store === "other"),
    ).toMatchObject([{ owner: "user_2", bytes: 5, count: 1 }]);
    await settle();
    expect(
      (await rows("objects")).find((r) => r.store === "other"),
    ).toMatchObject({ key: "o/mine", owner: "user_2", status: "ready" });
  });

  test("a new contentType is the copy's type, and the provider's", async () => {
    const { t, fake, objects, ready, row, rows, settle } = keyed();
    const { id } = await ready({ contentType: "image/png" }, "hello");
    const copy = vi.spyOn(fake, "copy");
    await t.run((ctx) =>
      objects.copy(ctx, {
        from: id,
        to: { store: "backup", key: "b/cat.webp", contentType: "image/webp" },
      }),
    );
    await settle();
    expect(copy).toHaveBeenCalledTimes(1);
    expect(copy.mock.calls[0]?.[3]).toMatchObject({
      contentType: "image/webp",
    });
    const dest = (await rows("objects")).find((r) => r._id !== id) as Row;
    // The source kept its type: the copy's differs, and it still succeeds.
    expect(dest).toMatchObject({ status: "ready", contentType: "image/webp" });
    expect(fake.objects.get("b/cat.webp")?.contentType).toBe("image/webp");
    expect(await row(id)).toMatchObject({ contentType: "image/png" });
  });

  test("a new contentType without key sets the type of a one-object copy", async () => {
    const { t, objects, ready, rows, settle } = keyed();
    const { id } = await ready({ contentType: "image/png" }, "hello");
    await t.run((ctx) =>
      objects.copy(ctx, {
        from: id,
        to: { store: "backup", contentType: "image/webp" },
      }),
    );
    await settle();
    const dest = (await rows("objects")).find((r) => r._id !== id) as Row;
    expect(dest).toMatchObject({
      status: "ready",
      key: `b/${dest._id}`,
      contentType: "image/webp",
    });
  });

  test("a type-less source copies type-less, the server copy sent without a type", async () => {
    const { t, fake, objects, typeless, rows, settle } = keyed();
    const { id } = await typeless();
    const copy = vi.spyOn(fake, "copy");
    await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "backup", key: "b/raw" } }),
    );
    await settle();
    expect(copy).toHaveBeenCalledTimes(1);
    const o = copy.mock.calls[0]?.[3];
    expect(o?.contentType).toBeUndefined();
    expect(o?.cacheControl).toBeUndefined();
    expect(o?.contentDisposition).toBeUndefined();
    const dest = (await rows("objects")).find((r) => r._id !== id) as Row;
    expect(dest).toMatchObject({ status: "ready", key: "b/raw" });
    expect(dest.contentType).toBeUndefined();
    expect(script.uploaded.at(-1)).toMatchObject({
      id: dest._id,
      contentType: "",
    });
  });

  test("a type-less source without key still copies as application/octet-stream", async () => {
    const { t, objects, typeless, rows, settle } = keyed();
    const { id } = await typeless();
    await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "backup" } }),
    );
    await settle();
    expect((await rows("objects")).find((r) => r._id !== id)).toMatchObject({
      status: "ready",
      contentType: "application/octet-stream",
    });
  });

  test("a type-less source needs contentType into a store with accept or cacheControl", async () => {
    const { t, objects, typeless, snapshot, rows, settle } = keyed();
    const { id } = await typeless();
    const before = await snapshot();
    for (const to of [
      { store: "pics", key: "p/raw" },
      { store: "cdn", key: "c/raw" },
    ]) {
      await expect(
        t.run((ctx) => objects.copy(ctx, { from: id, to })),
      ).rejects.toMatchObject({
        data: {
          code: "TYPE_REFUSED",
          message: expect.stringContaining("has no content type"),
        },
      });
    }
    expect(await snapshot()).toEqual(before);
    // With a type it is taken.
    await t.run((ctx) =>
      objects.copy(ctx, {
        from: id,
        to: { store: "pics", key: "p/raw.png", contentType: "image/png" },
      }),
    );
    await settle();
    expect(
      (await rows("objects")).find((r) => r.store === "pics"),
    ).toMatchObject({ status: "ready", contentType: "image/png" });
  });

  test("a type-less source's refusal names a move for a key move, and reads as before for a key copy", async () => {
    const { t, objects, typeless, snapshot } = keyed();
    const { id } = await typeless();
    const before = await snapshot();
    for (const kind of ["copy", "move"] as const) {
      await expect(
        t.run((ctx) =>
          objects[kind](ctx, { from: id, to: { store: "pics", key: "p/raw" } }),
        ),
      ).rejects.toMatchObject({
        data: {
          code: "TYPE_REFUSED",
          message: `object ${id} has no content type: pass to.contentType to ${kind} it into store "pics", which accepts only image/*`,
        },
      });
    }
    expect(await snapshot()).toEqual(before);
  });

  test("exclusive fields, and key or contentType with a prefix, are plain errors, with no job", async () => {
    const { t, objects, ready, snapshot } = keyed();
    const { id } = await ready({}, "hello");
    const before = await snapshot();
    const refused = async (run: () => Promise<unknown>, message: RegExp) => {
      const e = await run().catch((err: unknown) => err);
      expect(e).toBeInstanceOf(Error);
      expect((e as { data?: unknown }).data).toBeUndefined();
      expect((e as Error).message).toMatch(message);
    };
    await refused(
      () =>
        t.run((ctx) =>
          objects.copy(ctx, {
            from: id,
            to: { store: "backup", key: "b/k", keyPrefix: "b/" },
          }),
        ),
      /not both/,
    );
    for (const to of [
      { store: "backup", key: "b/k" },
      { store: "backup", contentType: "image/png" },
    ]) {
      await refused(
        () =>
          t.run((ctx) =>
            objects.copy(ctx, {
              from: { store: "files", prefix: "a/" },
              to,
            }),
          ),
        /^to\.key and to\.contentType are for a one-object copy, not a prefix copy$/,
      );
      await refused(
        () =>
          t.run((ctx) =>
            objects.move(ctx, { from: { store: "files", prefix: "a/" }, to }),
          ),
        /^to\.key and to\.contentType are for a one-object move, not a prefix move$/,
      );
    }
    expect(await snapshot()).toEqual(before);
  });

  test("a key the destination can't take is refused at the call", async () => {
    const { t, objects, ready, create, snapshot } = keyed();
    const { id, key: own } = await ready({ tenant: "org_1" }, "hello");
    // Held by another tenant's object, and by a pending upload.
    await ready({ store: "backup", key: "b/theirs", tenant: "org_2" }, "x");
    await create({ store: "backup", key: "b/pending" });
    // A tombstone on an immutable store: never reused.
    const gone = await ready(
      { store: "cdn", key: "c/gone", contentType: "image/png" },
      "x",
    );
    await t.run((ctx) => objects.delete(ctx, gone.id));
    const before = await snapshot();
    const cases: [Record<string, unknown>, Record<string, unknown>][] = [
      [
        { store: "media", key: "x" },
        { code: "CAPABILITY", capability: "appKeys" },
      ],
      [{ store: "backup", key: "b/../x" }, { code: "KEY_INVALID" }],
      [{ store: "backup", key: "x/y" }, { code: "KEY_INVALID" }],
      [{ store: "backup", key: "b/theirs" }, { code: "KEY_TAKEN" }],
      [{ store: "backup", key: "b/pending" }, { code: "KEY_TAKEN" }],
      [{ store: "cdn", key: "c/gone" }, { code: "KEY_TAKEN" }],
      // The source's own key, in its own store.
      [{ store: "files", key: own }, { code: "KEY_TAKEN" }],
    ];
    for (const [to, data] of cases) {
      await expect(
        t.run((ctx) => objects.copy(ctx, { from: id, to: to as never })),
      ).rejects.toMatchObject({ data });
    }
    expect(await snapshot()).toEqual(before);
  });

  test("a contentType the destination can't take is refused at the call", async () => {
    const { t, objects, ready, snapshot } = keyed();
    const { id } = await ready({}, "hello");
    const before = await snapshot();
    for (const [store, key, contentType] of [
      ["backup", "b/k", "nope"],
      ["backup", "b/k", `text/plain; x=${"a".repeat(250)}`],
      ["pics", "p/k", "text/plain"],
      // Without key too.
      ["pics", undefined, "text/plain"],
    ] as const) {
      await expect(
        t.run((ctx) =>
          objects.copy(ctx, {
            from: id,
            to: {
              store,
              contentType,
              ...(key === undefined ? {} : { key }),
            },
          }),
        ),
      ).rejects.toMatchObject({ data: { code: "TYPE_REFUSED" } });
    }
    expect(await snapshot()).toEqual(before);
  });

  test("a source or size the destination can't take is refused at the call", async () => {
    const { t, objects, ready, create, inComponent, snapshot } = keyed();
    const { id } = await ready({}, "hello");
    const pending = await create({});
    const big = await ready({}, "x".repeat(60));
    // The owner already holds 60 of `other`'s 100 bytes.
    await t.run((ctx) =>
      objects.copy(ctx, { from: big.id, to: { store: "other", key: "o/1" } }),
    );
    const before = await snapshot();
    await expect(
      t.run((ctx) =>
        objects.copy(ctx, {
          from: pending.id,
          to: { store: "backup", key: "b/k" },
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "NOT_READY" } });
    await expect(
      t.run((ctx) =>
        objects.copy(ctx, { from: id, to: { store: "small", key: "s/k" } }),
      ),
    ).rejects.toMatchObject({ data: { code: "TOO_LARGE" } });
    await expect(
      t.run((ctx) =>
        objects.copy(ctx, { from: big.id, to: { store: "other", key: "o/2" } }),
      ),
    ).rejects.toMatchObject({ data: { code: "QUOTA" } });
    expect(await snapshot()).toEqual(before);
    // A content type change in progress on the source.
    await inComponent((ctx) =>
      ctx.db.patch(id, {
        retyping: { contentType: "image/webp", workId: "w" },
      }),
    );
    await expect(
      t.run((ctx) =>
        objects.copy(ctx, { from: id, to: { store: "backup", key: "b/k" } }),
      ),
    ).rejects.toMatchObject({ data: { code: "NOT_READY" } });
    expect(await snapshot()).toEqual(before);
  });

  test("a destination without storedHeaders or multipart is refused at the call", async () => {
    const stored = keyed({ storedHeaders: false });
    const { id } = await stored.ready(
      { contentDisposition: 'attachment; filename="a"' },
      "hello",
    );
    await expect(
      stored.t.run((ctx) =>
        stored.objects.copy(ctx, {
          from: id,
          to: { store: "other", key: "o/k" },
        }),
      ),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "storedHeaders" },
    });
    resetAdapters();
    const single = keyed({
      multipart: false,
      maxSinglePut: 4,
      serverSideCopy: false,
    });
    const made = await single.ready({}, "hello");
    await expect(
      single.t.run((ctx) =>
        single.objects.copy(ctx, {
          from: made.id,
          to: { store: "other", key: "o/k" },
        }),
      ),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "multipart" },
    });
    expect(await single.rows("jobs")).toEqual([]);
  });

  test("the call's capability refusals name a move for a move, and read as in 0.2.1 for a copy", async () => {
    const refusal = async (
      h: ReturnType<typeof keyed>,
      id: ObjectId,
      to: Record<string, unknown>,
      capability: string,
      what: (verb: string) => string,
    ) => {
      for (const kind of ["copy", "move"] as const) {
        await expect(
          h.t.run((ctx) =>
            h.objects[kind](ctx, {
              from: id,
              to: to as { store: string },
            }),
          ),
        ).rejects.toMatchObject({
          data: {
            code: "CAPABILITY",
            capability,
            message: `${what(kind === "copy" ? "copying" : "moving")} is not supported by this store (${capability})`,
          },
        });
      }
      expect(await h.rows("jobs")).toEqual([]);
    };
    const stored = keyed({ storedHeaders: false });
    const withOwn = await stored.ready(
      { contentDisposition: 'attachment; filename="a"' },
      "hello",
    );
    for (const to of [{ store: "other" }, { store: "other", key: "o/k" }]) {
      await refusal(
        stored,
        withOwn.id,
        to,
        "storedHeaders",
        (verb) => `${verb} an object's own Content-Disposition`,
      );
    }
    resetAdapters();
    const single = keyed({
      multipart: false,
      maxSinglePut: 4,
      serverSideCopy: false,
    });
    const five = await single.ready({}, "hello");
    await refusal(
      single,
      five.id,
      { store: "other" },
      "multipart",
      (verb) =>
        `${verb} 5 bytes into store "other" (over its single-upload limit of 4)`,
    );
    resetAdapters();
    const convex = keyed();
    const one = await convex.ready({}, "hello");
    await refusal(
      convex,
      one.id,
      { store: "media", keyPrefix: "m/" },
      "appKeys",
      (verb) => `${verb} to a chosen key prefix`,
    );
  });

  test("a key copy whose source went before it began fails, and its key is freed once cleaned", async () => {
    const { t, far, objects, ready, rows, settle } = keyed();
    const { id } = await ready({}, "hello");
    await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "other", key: "o/k" } }),
    );
    // Deleted before the job runs: the item settles as missing, and the
    // destination registered at the call fails, its quota released.
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(await rows("jobItems")).toMatchObject([{ status: "missing" }]);
    const dest = (await rows("objects")).find((r) => r.store === "other");
    expect(dest).toMatchObject({ key: "o/k", status: "failed" });
    expect(
      (await rows("usage")).find((u) => u.store === "other"),
    ).toMatchObject({ bytes: 0, count: 0 });
    expect(far.objects.has("o/k")).toBe(false);
    // No link was ever signed for the key: cleaned, it is free again.
    const again = await ready({}, "again");
    await t.run((ctx) =>
      objects.copy(ctx, {
        from: again.id,
        to: { store: "other", key: "o/k" },
      }),
    );
    await settle();
    expect(
      (await rows("objects")).filter(
        (r) => r.store === "other" && r.status === "ready",
      ),
    ).toMatchObject([{ key: "o/k" }]);
  });

  test("a key copy whose source changed between the call and its first step fails", async () => {
    const { t, objects, ready, inComponent, rows, settle } = keyed();
    const { id } = await ready({}, "hello");
    await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "backup", key: "b/k" } }),
    );
    // A replacement completed in between: another version, another size.
    await inComponent((ctx) => ctx.db.patch(id, { etag: '"v2"', size: 9 }));
    await settle();
    expect(await rows("jobItems")).toMatchObject([
      { status: "failed", error: "the source changed before the copy began" },
    ]);
    expect(
      (await rows("objects")).find((r) => r.store === "backup"),
    ).toMatchObject({ key: "b/k", status: "failed" });
  });

  test("a move to an exact key in its own store renames it, keeping its id", async () => {
    const { t, fake, objects, ready, row, rows, settle } = keyed();
    const { id, key } = await ready(
      { metadata: { title: "cat" }, tenant: "org_1" },
      "hello",
    );
    const jobId = await t.run((ctx) =>
      objects.move(ctx, { from: id, to: { store: "files", key: "a/renamed" } }),
    );
    await settle();
    expect(await row(id)).toMatchObject({
      store: "files",
      key: "a/renamed",
      status: "ready",
      tenant: "org_1",
      contentType: "image/png",
      metadata: { title: "cat" },
      size: 5,
    });
    // A component key becomes the app's: a replace overwrites it in place.
    expect((await row(id))?.componentKey).toBeUndefined();
    expect(text(fake.objects.get("a/renamed")?.body)).toBe("hello");
    expect(fake.objects.has(key)).toBe(false);
    expect(
      await t.run((ctx) =>
        objects.getByKey(ctx, "files", "a/renamed", "org_1"),
      ),
    ).toMatchObject({ id });
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      kind: "move",
      status: "done",
    });
    expect(script.deleted).toEqual([]);
    expect((await rows("objects")).filter((r) => r._id !== id)).toMatchObject([
      { key, status: "deleted", movedTo: id },
    ]);
  });

  test("a move to another store's exact key, with and without a new type", async () => {
    const { t, fake, far, objects, ready, row, settle } = keyed();
    const a = await ready({}, "hello");
    const b = await ready({}, "world");
    await t.run((ctx) =>
      objects.move(ctx, { from: a.id, to: { store: "other", key: "o/a" } }),
    );
    await t.run((ctx) =>
      objects.move(ctx, {
        from: b.id,
        to: { store: "backup", key: "b/b.webp", contentType: "image/webp" },
      }),
    );
    await settle();
    expect(await row(a.id)).toMatchObject({
      store: "other",
      key: "o/a",
      contentType: "image/png",
      status: "ready",
    });
    expect(text(far.objects.get("o/a")?.body)).toBe("hello");
    expect(await row(b.id)).toMatchObject({
      store: "backup",
      key: "b/b.webp",
      contentType: "image/webp",
      status: "ready",
    });
    expect(fake.objects.get("b/b.webp")?.contentType).toBe("image/webp");
    expect(fake.objects.has(a.key)).toBe(false);
    expect(fake.objects.has(b.key)).toBe(false);
  });

  test("a new contentType without key retypes a one-object move", async () => {
    const { t, objects, ready, row, settle } = keyed();
    const { id } = await ready({}, "hello");
    await t.run((ctx) =>
      objects.move(ctx, {
        from: id,
        to: { store: "backup", contentType: "image/webp" },
      }),
    );
    await settle();
    // The key the destination chose: its prefix and the destination row's id.
    expect(await row(id)).toMatchObject({
      store: "backup",
      key: expect.stringMatching(/^b\//),
      contentType: "image/webp",
    });
  });

  test("a move without contentType keeps the object's type, none included", async () => {
    const { t, objects, typeless, row, settle } = keyed();
    const { id } = await typeless("hello");
    await t.run((ctx) =>
      objects.move(ctx, { from: id, to: { store: "backup", key: "b/raw" } }),
    );
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ store: "backup", key: "b/raw", status: "ready" });
    expect(r?.contentType).toBeUndefined();
  });

  test("a move to an exact key is refused at the call as a key copy is", async () => {
    const { t, objects, ready, create, snapshot } = keyed();
    const { id, key: own } = await ready({ tenant: "org_1" }, "hello");
    await ready({ store: "backup", key: "b/theirs", tenant: "org_2" }, "x");
    await create({ store: "backup", key: "b/pending" });
    const before = await snapshot();
    const cases: [Record<string, unknown>, Record<string, unknown>][] = [
      [
        { store: "media", key: "x" },
        {
          code: "CAPABILITY",
          capability: "appKeys",
          message:
            "moving to a chosen key is not supported by this store (appKeys)",
        },
      ],
      [{ store: "backup", key: "b/../x" }, { code: "KEY_INVALID" }],
      [{ store: "backup", key: "x/y" }, { code: "KEY_INVALID" }],
      [{ store: "backup", key: "b/theirs" }, { code: "KEY_TAKEN" }],
      [{ store: "backup", key: "b/pending" }, { code: "KEY_TAKEN" }],
      // The source's own key, in its own store.
      [{ store: "files", key: own }, { code: "KEY_TAKEN" }],
      [
        { store: "pics", key: "p/x", contentType: "text/html" },
        { code: "TYPE_REFUSED" },
      ],
      [{ store: "small", key: "s/x" }, { code: "TOO_LARGE" }],
    ];
    for (const [to, data] of cases) {
      await expect(
        t.run((ctx) => objects.move(ctx, { from: id, to: to as never })),
      ).rejects.toMatchObject({ data });
    }
    // A move keeps the owner.
    await expect(
      t.run((ctx) =>
        objects.move(ctx, {
          from: id,
          to: { store: "backup", key: "b/k" },
          owner: "x",
        } as never),
      ),
    ).rejects.toThrow("a move keeps the object's owner");
    expect(await snapshot()).toEqual(before);
  });

  test("a type-less source moved to an exact key needs contentType into a store with accept", async () => {
    const { t, objects, typeless, row, settle } = keyed();
    const { id } = await typeless("hello");
    await expect(
      t.run((ctx) =>
        objects.move(ctx, { from: id, to: { store: "pics", key: "p/raw" } }),
      ),
    ).rejects.toMatchObject({ data: { code: "TYPE_REFUSED" } });
    await t.run((ctx) =>
      objects.move(ctx, {
        from: id,
        to: { store: "pics", key: "p/raw.png", contentType: "image/png" },
      }),
    );
    await settle();
    expect(await row(id)).toMatchObject({
      store: "pics",
      key: "p/raw.png",
      contentType: "image/png",
    });
  });

  test("a move to a used-up quota is refused at the call", async () => {
    const { t, objects, ready, snapshot } = keyed();
    const { id } = await ready({}, "x".repeat(101));
    const before = await snapshot();
    await expect(
      t.run((ctx) =>
        objects.move(ctx, { from: id, to: { store: "other", key: "o/big" } }),
      ),
    ).rejects.toMatchObject({ data: { code: "QUOTA" } });
    expect(await snapshot()).toEqual(before);
  });

  test("a key move whose source changed or moved before its first step fails, leaving the object alone", async () => {
    const { t, objects, ready, row, rows, inComponent, settle } = keyed();
    const changed = await ready({}, "hello");
    const moved = await ready({}, "world");
    await t.run((ctx) =>
      objects.move(ctx, {
        from: changed.id,
        to: { store: "backup", key: "b/one" },
      }),
    );
    await t.run((ctx) =>
      objects.move(ctx, {
        from: moved.id,
        to: { store: "backup", key: "b/two" },
      }),
    );
    // Before the first steps: a new version of one, and the other at
    // another place with the same bytes (as a single-part server copy
    // keeps the etag).
    await inComponent((ctx) =>
      ctx.db.patch(changed.id, { etag: '"v2"', size: 9 }),
    );
    await inComponent((ctx) =>
      ctx.db.patch(moved.id, { store: "other", key: "o/elsewhere" }),
    );
    await settle();
    expect(await rows("jobItems")).toMatchObject([
      { status: "failed", error: "the source changed before the move began" },
      { status: "failed", error: "the source changed before the move began" },
    ]);
    expect(await row(changed.id)).toMatchObject({
      store: "files",
      key: changed.key,
      status: "ready",
    });
    expect(await row(moved.id)).toMatchObject({
      store: "other",
      key: "o/elsewhere",
    });
    expect(
      (await rows("objects"))
        .filter((r) => r.store === "backup")
        .map((r) => [r.key, r.status]),
    ).toEqual([
      ["b/one", "failed"],
      ["b/two", "failed"],
    ]);
  });

  test("a key move of an object being replaced, or with key and keyPrefix, is refused at the call", async () => {
    const { t, objects, ready, snapshot } = keyed();
    const { id } = await ready({}, "hello");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const before = await snapshot();
    await expect(
      t.run((ctx) =>
        objects.move(ctx, { from: id, to: { store: "backup", key: "b/k" } }),
      ),
    ).rejects.toMatchObject({ data: { code: "NOT_READY" } });
    await expect(
      t.run((ctx) =>
        objects.move(ctx, {
          from: id,
          to: { store: "backup", key: "b/k", keyPrefix: "b/" },
        }),
      ),
    ).rejects.toThrow("pass to.key or to.keyPrefix, not both");
    expect(await snapshot()).toEqual(before);
  });

  test("a key copy whose source moved (same version) before its first step still copies, as in 0.2.1", async () => {
    const { t, fake, objects, ready, rows, inComponent, settle } = keyed();
    const { id, key } = await ready({}, "hello");
    await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "backup", key: "b/k" } }),
    );
    // Elsewhere with the same bytes before the first step (as a single-part
    // server-side move keeps the etag).
    const bytes = fake.objects.get(key);
    if (bytes === undefined) throw new Error("no source bytes");
    fake.objects.set("a/elsewhere", bytes);
    fake.objects.delete(key);
    await inComponent((ctx) => ctx.db.patch(id, { key: "a/elsewhere" }));
    await settle();
    expect(await rows("jobItems")).toMatchObject([{ status: "done" }]);
    expect(
      (await rows("objects")).find((r) => r.store === "backup"),
    ).toMatchObject({ key: "b/k", status: "ready" });
    expect(text(fake.objects.get("b/k")?.body)).toBe("hello");
  });

  for (const [what, patch] of [
    ["only its store", { store: "other" }],
    ["only its key", { key: "a/elsewhere" }],
  ] as const) {
    test(`a key move whose source changed ${what} before its first step fails`, async () => {
      const { t, objects, ready, row, rows, inComponent, settle } = keyed();
      const { id } = await ready({}, "hello");
      await t.run((ctx) =>
        objects.move(ctx, { from: id, to: { store: "backup", key: "b/k" } }),
      );
      await inComponent((ctx) => ctx.db.patch(id, patch));
      await settle();
      expect(await rows("jobItems")).toMatchObject([
        { status: "failed", error: "the source changed before the move began" },
      ]);
      expect(await row(id)).toMatchObject({ ...patch, status: "ready" });
    });
  }
});
