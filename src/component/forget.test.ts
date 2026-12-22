/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import {
  appFiles,
  complete,
  createIn,
  storeInApp,
  storeInComponent,
} from "../../test/appFiles.js";
import { minio, NOW, type Row, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";

const DAY = 24 * 3_600_000;
const quota = { perOwner: { count: 1000, bytes: "1 GB" } } as const;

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

type Harness = ReturnType<typeof setup>;

const forget = (h: Harness, ref: Parameters<Harness["objects"]["forget"]>[1]) =>
  h.t.run((ctx) => h.objects.forget(ctx, ref));

const usage = (h: Harness) => h.rows("usage");

/** Registers a stored file of the app store `files` as an object. */
const registered = async (h: Harness, body = "hello") => {
  const key = await storeInApp(h, body);
  const id = await h.t.run((ctx) =>
    h.objects.register(ctx, { store: "files", key, owner: "user_1" }),
  );
  return { id, key };
};

/** Gives the row a stray owing `bytes` reserved bytes, as a replacement leaves. */
async function addStray(h: Harness, id: string, key: string, bytes: number) {
  await h.inComponent(async (ctx) => {
    await ctx.db.patch(id, { strays: [{ key, bytes }] });
    const u = (await ctx.db.query("usage").collect())[0] as Row;
    await ctx.db.patch(u._id as string, { bytes: (u.bytes as number) + bytes });
  });
}

describe("forget on an S3 store", () => {
  test("a ready row becomes a forgotten tombstone: usage released, bytes and hook untouched", async () => {
    const h = setup({ files: { ...minio, quota, tombstoneRetention: "7d" } });
    const { id, key } = await h.ready();
    expect(await usage(h)).toMatchObject([{ bytes: 5, count: 1 }]);
    const deletes = vi.spyOn(h.fake, "delete");
    const deleteMany = vi.spyOn(h.fake, "deleteMany");
    await forget(h, id);
    await h.settle();
    expect(await h.row(id)).toMatchObject({
      status: "deleted",
      forgotten: true,
      deletedAt: expect.any(Number),
      purgeAt: expect.any(Number),
    });
    const tomb = await h.row(id);
    expect((tomb?.purgeAt as number) - (tomb?.deletedAt as number)).toBe(
      7 * DAY,
    );
    expect(await usage(h)).toMatchObject([{ bytes: 0, count: 0 }]);
    expect(h.fake.objects.has(key)).toBe(true);
    expect(deletes).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
    expect(script.deleted).toEqual([]);
    expect(await h.rows("cleaned")).toEqual([]);
    expect(await h.t.run((ctx) => h.objects.get(ctx, id))).toMatchObject({
      status: "deleted",
      forgotten: true,
    });
    // Purged after the retention, bytes still there.
    await h.advance(7 * DAY);
    expect(await h.row(id)).toBeNull();
    expect(h.fake.objects.has(key)).toBe(true);
  });

  test("the strays it holds stay owed, with their reservation released", async () => {
    const h = setup({ files: { ...minio, quota, tombstoneRetention: "1d" } });
    const { id } = await h.ready();
    await h.upload("old/version", "old!");
    await addStray(h, id, "old/version", 4);
    expect(await usage(h)).toMatchObject([{ bytes: 9, count: 1 }]);
    await forget(h, id);
    expect(await usage(h)).toMatchObject([{ bytes: 0, count: 0 }]);
    const r = await h.row(id);
    expect(r?.strays).toEqual([{ key: "old/version" }]);
    // The stray is still cleaned; the row's own file is not.
    await h.settle();
    await h.advance(DAY);
    expect(h.fake.objects.has("old/version")).toBe(false);
    expect(h.fake.objects.size).toBe(1);
    expect(await h.row(id)).toBeNull();
  });

  test("the key is free again, by id or by ref, and a second forget is a no-op", async () => {
    const h = setup({ files: { ...minio, quota, tombstoneRetention: "7d" } });
    const { id } = await h.ready({ key: "a.png" });
    await expect(h.create({ key: "a.png" })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    await forget(h, { store: "files", key: "a.png" });
    const before = await h.row(id);
    await forget(h, id);
    await forget(h, { store: "files", key: "a.png" });
    expect(await h.row(id)).toEqual(before);
    expect(await usage(h)).toMatchObject([{ bytes: 0, count: 0 }]);
    await expect(h.create({ key: "a.png" })).resolves.toMatchObject({
      id: expect.any(String),
    });
  });

  test("an immutable store keeps the key taken after the tombstone is purged", async () => {
    const h = setup({
      files: { ...minio, quota, immutable: true, tombstoneRetention: "1d" },
    });
    const { id } = await h.ready({ key: "a.png" });
    await forget(h, id);
    await expect(h.create({ key: "a.png" })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    await h.advance(DAY);
    expect(await h.row(id)).toBeNull();
    await expect(h.create({ key: "a.png" })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
  });

  test("an unknown ref is NOT_FOUND", async () => {
    const h = setup({ files: { ...minio, quota } });
    await expect(
      forget(h, { store: "files", key: "nope" }),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
  });

  test("pending, replacing, deleting, retyping and an owed failure are NOT_READY and change nothing", async () => {
    const h = setup({ files: { ...minio, quota } });
    const refused = async (id: string) => {
      const before = await h.row(id);
      const usageBefore = await usage(h);
      await expect(forget(h, id as never)).rejects.toMatchObject({
        data: { code: "NOT_READY" },
      });
      expect(await h.row(id)).toEqual(before);
      expect(await usage(h)).toEqual(usageBefore);
    };
    const pending = await h.create();
    await refused(pending.id);

    const replacing = await h.ready();
    await h.t.run((ctx) =>
      h.objects.replace(ctx, replacing.id, {
        contentType: "image/png",
        size: 3,
      }),
    );
    expect((await h.row(replacing.id))?.replacing).toBeDefined();
    await refused(replacing.id);

    const deleting = await h.ready();
    await h.t.run((ctx) => h.objects.delete(ctx, deleting.id));
    expect(await h.row(deleting.id)).toMatchObject({ status: "deleting" });
    await refused(deleting.id);

    const retyping = await h.ready();
    await h.inComponent((ctx) =>
      ctx.db.patch(retyping.id, {
        retyping: { contentType: "image/webp", workId: "w" },
      }),
    );
    await refused(retyping.id);

    const owed = await h.ready();
    await h.inComponent((ctx) => ctx.db.patch(owed.id, { status: "failed" }));
    await refused(owed.id);
  });

  test("a failed row whose cleanup ran becomes a tombstone and releases nothing", async () => {
    const h = setup({ files: { ...minio, quota } });
    const { id } = await h.create();
    const keep = await h.ready();
    const held = await usage(h);
    await h.inComponent((ctx) =>
      ctx.db.patch(id, {
        status: "failed",
        failure: "no",
        purgeAt: NOW + DAY,
      }),
    );
    await forget(h, id);
    expect(await h.row(id)).toMatchObject({
      status: "deleted",
      forgotten: true,
    });
    expect((await h.row(id))?.failure).toBeUndefined();
    expect(await usage(h)).toEqual(held);
    expect(await h.row(keep.id)).toMatchObject({ status: "ready" });
  });
});

describe("forget on an app store", () => {
  const app = {
    files: { provider: "app" as const, quota, tombstoneRetention: "1d" },
  };

  test("a registered row becomes a forgotten tombstone; the file, the hook and the log are untouched", async () => {
    const h = setup(app);
    const { id, key } = await registered(h);
    expect(await usage(h)).toMatchObject([{ bytes: 5, count: 1 }]);
    await forget(h, id);
    await h.settle();
    expect(await h.row(id)).toMatchObject({
      status: "deleted",
      forgotten: true,
      deletedAt: expect.any(Number),
    });
    expect(await usage(h)).toMatchObject([{ bytes: 0, count: 0 }]);
    expect(await appFiles(h)).toHaveLength(1);
    expect(await h.t.run((ctx) => ctx.storage.getUrl(key))).not.toBeNull();
    expect(script.deleted).toEqual([]);
    expect(await h.rows("cleaned")).toEqual([]);
    await h.advance(DAY);
    expect(await h.row(id)).toBeNull();
    expect(await appFiles(h)).toHaveLength(1);
  });

  test("the file can be registered again, and the second forget of a tombstone is a no-op", async () => {
    const h = setup(app);
    const { id, key } = await registered(h);
    await forget(h, id);
    await forget(h, id);
    const again = await h.t.run((ctx) =>
      h.objects.register(ctx, { store: "files", key, owner: "user_2" }),
    );
    expect(again).not.toBe(id);
    expect(await h.row(again)).toMatchObject({ status: "ready", key });
    expect(await usage(h)).toHaveLength(2);
  });

  test("on an immutable app store the key stays taken: register and completeUpload refuse it", async () => {
    const h = setup({ files: { ...app.files, immutable: true } });
    const upload = await createIn(h, "files");
    const { id, key } = await registered(h);
    await forget(h, id);
    await expect(
      h.t.run((ctx) =>
        h.objects.register(ctx, { store: "files", key, owner: "user_2" }),
      ),
    ).rejects.toMatchObject({
      data: {
        code: "KEY_TAKEN",
        message: `the app's file ${key} is already registered in an app store`,
      },
    });
    await expect(complete(h, upload.id, key)).rejects.toMatchObject({
      data: {
        code: "KEY_TAKEN",
        message: `the app's file ${key} is already registered in an app store`,
      },
    });
    expect(await h.row(upload.id)).toMatchObject({ status: "pending" });
    expect((await h.rows("objects")).filter((r) => r.key === key)).toEqual([
      expect.objectContaining({ _id: id, status: "deleted" }),
    ]);
  });

  test("on an app store that isn't immutable, completeUpload takes a forgotten file", async () => {
    const h = setup(app);
    const upload = await createIn(h, "files");
    const { id, key } = await registered(h);
    await forget(h, id);
    await complete(h, upload.id, key);
    await h.settle();
    expect(await h.row(upload.id)).toMatchObject({ status: "ready", key });
  });

  test("a forgotten file is adopted again by the next adopt", async () => {
    const h = setup(app);
    const { id, key } = await registered(h);
    await forget(h, id);
    await h.settle();
    const { owners } = await import("../../test/harness.js");
    script.owners = (keys) => keys.map(() => "user_9");
    await h.t.run((ctx) =>
      h.objects.adopt(ctx, { store: "files", prefix: "", owner: owners }),
    );
    await h.settle();
    const live = (await h.rows("objects")).filter(
      (r) => r.status === "ready" && r.key === key,
    );
    expect(live).toMatchObject([{ owner: "user_9", origin: "adopted" }]);
    expect(await appFiles(h)).toHaveLength(1);
  });

  test("each NOT_READY case, and NOT_FOUND", async () => {
    const h = setup(app);
    await expect(
      forget(h, { store: "files", key: "nope" }),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
    const pending = await h.t.run((ctx) =>
      h.objects.createUpload(ctx, {
        store: "files",
        owner: "u",
        contentType: "text/plain",
        size: 5,
      }),
    );
    await expect(forget(h, pending.id)).rejects.toMatchObject({
      data: { code: "NOT_READY" },
    });
    const deleting = await registered(h);
    await h.t.run((ctx) => h.objects.delete(ctx, deleting.id));
    await expect(forget(h, deleting.id)).rejects.toMatchObject({
      data: { code: "NOT_READY" },
    });
    const owed = await registered(h, "other");
    await h.inComponent((ctx) => ctx.db.patch(owed.id, { status: "failed" }));
    await expect(forget(h, owed.id)).rejects.toMatchObject({
      data: { code: "NOT_READY" },
    });
    const retyping = await registered(h, "third");
    await h.inComponent((ctx) =>
      ctx.db.patch(retyping.id, {
        retyping: { contentType: "image/webp", workId: "w" },
      }),
    );
    await expect(forget(h, retyping.id)).rejects.toMatchObject({
      data: { code: "NOT_READY" },
    });
  });

  test("the strays it holds stay owed", async () => {
    const h = setup(app);
    const { id } = await registered(h);
    const stray = await storeInApp(h, "old!");
    await h.inComponent(async (ctx) => {
      await ctx.db.patch(id, { strays: [{ key: stray, bytes: 4 }] });
      const u = (await ctx.db.query("usage").collect())[0] as Row;
      await ctx.db.patch(u._id as string, { bytes: 9 });
    });
    await forget(h, id);
    expect(await usage(h)).toMatchObject([{ bytes: 0, count: 0 }]);
    expect((await h.row(id))?.strays).toEqual([{ key: stray }]);
    await h.settle();
    await h.advance(DAY);
    expect(await appFiles(h)).toHaveLength(1);
    expect(await h.row(id)).toBeNull();
  });
});

describe("forget on a Convex store", () => {
  /** Files can be claimed for at most 1 h 15 min: the orphan sweep's horizon is 2 h 15 min. */
  const convex = {
    files: {
      provider: "convex" as const,
      pendingTtl: "1h",
      uploadTtl: "15m",
      tombstoneRetention: "1d",
    },
  };
  const componentFiles = async (h: Harness) =>
    (
      await h.inComponent<Row[]>((ctx) =>
        ctx.db.system.query("_storage").collect(),
      )
    ).map((f) => f._id);

  test("the row becomes a tombstone and nothing is deleted at once; the orphan sweep may delete the file later", async () => {
    const h = setup(convex);
    const { id } = await createIn(h, "files", 5);
    const file = await storeInComponent(h, "hello");
    await complete(h, id, file);
    await h.settle();
    expect(await h.row(id)).toMatchObject({ status: "ready", key: file });
    await forget(h, id);
    await h.settle();
    expect(await h.row(id)).toMatchObject({
      status: "deleted",
      forgotten: true,
    });
    expect(await componentFiles(h)).toEqual([file]);
    expect(await h.rows("cleaned")).toEqual([]);
    // The key is free, and the file is the component's: once it ages past
    // the horizon the orphan sweep finds nothing holding it.
    await h.advance(3 * 3_600_000);
    expect(await componentFiles(h)).toEqual([]);
  });
});
