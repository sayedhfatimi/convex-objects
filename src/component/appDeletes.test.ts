/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as appStorageModule from "../../test/app/appStorage.js";
import { resetScript, script } from "../../test/app/script.js";
import {
  app,
  appFileIds,
  complete,
  createIn,
  deletesAsked,
  left,
  readyIn,
  replace,
  serveConvexStorage,
  storeInApp,
  storeInComponent,
} from "../../test/appFiles.js";
import { HOUR, minio, NOW, type Row, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";
import type { ObjectId } from "../shared/types.js";
import * as serverModule from "./server.js";

/**
 * Deletion rules on an app store (contract G): the component never deletes
 * a file of the app's that a caller named and nobody verified; it deletes
 * what it registered, adopted or wrote itself, as on every other store.
 */

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetAdapters();
});

type Harness = ReturnType<typeof setup>;

const idOf = (f: string | { storageId: string }) =>
  typeof f === "string" ? f : f.storageId;

describe("an app store keeps a file a caller named and nobody verified", () => {
  test("an upload too large fails, leaves its file and says so", async () => {
    // A retention past 24.8 days overflows the fake timers.
    const h = setup({
      files: { ...app, maxSize: 4, tombstoneRetention: "7d" },
    });
    const { id } = await createIn(h, "files", 4);
    const file = await storeInApp(h, "hello");
    await complete(h, id, file);
    await h.settle();
    expect(await h.row(id)).toMatchObject({
      status: "failed",
      failure: `5 bytes is over store "files"'s limit of 4${left(file)}`,
    });
    // Its cleanup ran (the row is due for purge) and left the file; so did
    // the purge.
    const purgeAt = (await h.row(id))?.purgeAt as number;
    expect(purgeAt).toEqual(expect.any(Number));
    expect(await appFileIds(h)).toEqual([file]);
    await h.until(purgeAt + 1);
    expect(await h.row(id)).toBeNull();
    expect(await appFileIds(h)).toEqual([file]);
  });

  test("an upload of the wrong type fails, leaves its file and says so", async () => {
    const h = setup({ files: { ...app, accept: ["image/png"] } });
    const { id } = await createIn(h, "files", 5, { contentType: "image/png" });
    const file = await storeInApp(h, "hello", "text/plain");
    await complete(h, id, file);
    await h.settle();
    expect(await h.row(id)).toMatchObject({
      status: "failed",
      failure: `stored as text/plain, declared as image/png${left(file)}`,
    });
    await h.advance(2 * 24 * HOUR);
    expect(await appFileIds(h)).toEqual([file]);
  });

  test("a failed replacement leaves its new file, and the old version keeps serving", async () => {
    const h = setup({ files: { ...app, maxSize: 5 } });
    const { id, storageId: old } = await readyIn(h, "files", "hello");
    await replace(h, id, 5);
    const next = await storeInApp(h, "toolong!");
    await complete(h, id, next);
    await h.settle();
    const row = await h.row(id);
    expect(row).toMatchObject({
      status: "ready",
      key: old,
      failure: `the replace failed: 8 bytes is over store "files"'s limit of 5${left(next)}`,
    });
    expect(row?.replacing).toBeUndefined();
    expect(row?.strays).toBeUndefined();
    await h.advance(2 * 24 * HOUR);
    expect(await appFileIds(h)).toEqual([next, old].sort());
    expect(await h.t.run((ctx) => h.objects.downloadUrl(ctx, id))).toBe(
      await h.t.run((ctx) => ctx.storage.getUrl(old)),
    );
  });

  test("a verification that runs out of retries fails an upload and a replacement, leaving both files", async () => {
    const h = setup({ files: app });
    const { id: x, storageId: old } = await readyIn(h, "files", "hello");
    await replace(h, x, 6);
    const next = await storeInApp(h, "second");
    await complete(h, x, next);
    const { id: y } = await createIn(h, "files", 5);
    const file = await storeInApp(h, "fresh");
    await complete(h, y, file);
    // The app's storage can't be read: every attempt fails.
    vi.spyOn(
      appStorageModule.fileMeta as unknown as { _handler: () => unknown },
      "_handler",
    ).mockRejectedValue(new Error("the app's storage is unreachable"));
    await h.advance(2 * 60_000);
    expect(await h.row(x)).toMatchObject({
      status: "ready",
      key: old,
      failure: expect.stringMatching(
        new RegExp(
          `^the replace failed: verification failed: .*${left(next)}$`,
        ),
      ),
    });
    expect(await h.row(y)).toMatchObject({
      status: "failed",
      failure: expect.stringMatching(
        new RegExp(`^verification failed: .*${left(file)}$`),
      ),
    });
    await h.advance(2 * 24 * HOUR);
    expect(await appFileIds(h)).toEqual([old, next, file].sort());
  });

  test("a delete of an upload completed but not verified leaves its file", async () => {
    const h = setup({ files: app });
    const { id } = await createIn(h, "files", 5);
    const file = await storeInApp(h, "hello");
    await complete(h, id, file);
    await h.t.run((ctx) => h.objects.delete(ctx, id));
    await h.settle();
    expect(await h.row(id)).toMatchObject({ status: "deleted" });
    expect(await appFileIds(h)).toEqual([file]);
    expect(script.deleted).toEqual([]);
  });

  test("a delete of an object whose replacement is completed but not verified deletes the old file and leaves the new one", async () => {
    const h = setup({ files: app });
    const { id, storageId: old } = await readyIn(h, "files", "hello");
    await replace(h, id, 6);
    const next = await storeInApp(h, "second");
    await complete(h, id, next);
    await h.t.run((ctx) => h.objects.delete(ctx, id));
    await h.settle();
    expect(await h.row(id)).toMatchObject({ status: "deleted" });
    expect(await appFileIds(h)).toEqual([next]);
    expect(script.deleted).toMatchObject([{ id, key: old }]);
  });

  test("an expiry while a completed replacement awaits verification deletes the old file and leaves the new one", async () => {
    const h = setup({ files: app });
    const expiresAt = NOW + HOUR;
    const { id, storageId: old } = await readyIn(h, "files", "hello", {
      expiresAt,
    });
    // To a second before the expiry, nothing after it run.
    vi.advanceTimersByTime(expiresAt - 1000 - Date.now());
    await h.settle(0);
    await replace(h, id, 6);
    const next = await storeInApp(h, "second");
    await complete(h, id, next);
    // The app's storage can't be read meanwhile: verification keeps retrying.
    vi.spyOn(
      appStorageModule.fileMeta as unknown as { _handler: () => unknown },
      "_handler",
    ).mockRejectedValue(new Error("the app's storage is unreachable"));
    await h.advance(60_000);
    expect(await h.row(id)).toMatchObject({ status: "deleted" });
    expect(await appFileIds(h)).toEqual([next]);
    expect(script.deleted).toMatchObject([{ id, key: old }]);
  });

  test("a sweep that finds invalid bytes at a key a caller named leaves the file", async () => {
    const h = setup({ files: { ...app, maxSize: 4, pendingTtl: "1h" } });
    const asked = deletesAsked();
    const { id } = await createIn(h, "files", 4);
    const file = await storeInApp(h, "hello");
    // An upload holding a caller's key that nobody is verifying: the sweep
    // verifies it (no public call leaves a row so; the sweep must still
    // keep the file).
    await h.inComponent((ctx) => ctx.db.patch(id, { key: file }));
    await h.advance(2 * HOUR);
    expect(await h.row(id)).toBeNull();
    expect(await appFileIds(h)).toEqual([file]);
    expect(asked()).toEqual([]);
  });

  test("a pending upload expiring with no key deletes nothing", async () => {
    const h = setup({ files: { ...app, pendingTtl: "1h" } });
    const seeded = await storeInApp(h, "nobody's");
    const asked = deletesAsked();
    const { id } = await createIn(h, "files", 5);
    await h.advance(2 * HOUR);
    expect(await h.row(id)).toBeNull();
    expect(await appFileIds(h)).toEqual([seeded]);
    expect(asked()).toEqual([]);
  });
});

describe("an app store deletes what it registered or wrote, and nothing else", () => {
  test("delete, deleteMany, a verified replace, expiry and deletePrefix delete exactly their files", async () => {
    const h = setup({ files: app });
    const seeded = await storeInApp(h, "nobody's");
    const a = await readyIn(h, "files", "a");
    const b = await readyIn(h, "files", "b");
    const c = await readyIn(h, "files", "c");
    const d = await readyIn(h, "files", "d");
    const x = await readyIn(h, "files", "x");
    const expiring = await storeInApp(h, "e");
    await h.t.run((ctx) =>
      h.objects.register(ctx, {
        store: "files",
        key: expiring,
        owner: "user_1",
        expiresAt: NOW + HOUR,
      }),
    );
    expect(await appFileIds(h)).toEqual(
      [seeded, a, b, c, d, x].map(idOf).concat(expiring).sort(),
    );

    await h.t.run((ctx) => h.objects.delete(ctx, a.id));
    await h.settle();
    expect(await appFileIds(h)).toEqual(
      [seeded, b, c, d, x].map(idOf).concat(expiring).sort(),
    );

    await h.t.action((ctx) => h.objects.deleteMany(ctx, [b.id, c.id]));
    await h.settle();
    expect(await appFileIds(h)).toEqual(
      [seeded, d, x].map(idOf).concat(expiring).sort(),
    );

    await replace(h, x.id, 2);
    const x2 = await storeInApp(h, "x2");
    await complete(h, x.id, x2);
    await h.settle();
    expect(await h.row(x.id)).toMatchObject({ status: "ready", key: x2 });
    expect(await appFileIds(h)).toEqual(
      [seeded, d].map(idOf).concat(expiring, x2).sort(),
    );

    await h.advance(HOUR + 60_000);
    expect(await appFileIds(h)).toEqual(
      [seeded, d].map(idOf).concat(x2).sort(),
    );

    await h.t.run((ctx) =>
      h.objects.deletePrefix(ctx, { store: "files", prefix: "" }),
    );
    await h.advance(60_000);
    expect(await appFileIds(h)).toEqual([seeded]);
    const live = (await h.rows("objects")).filter(
      (r) => r.status !== "deleted",
    );
    expect(live).toEqual([]);
  }, 30_000);

  test("a put whose row moved on deletes the file it wrote", async () => {
    const h = setup({ files: app });
    const seeded = await storeInApp(h, "nobody's");
    serveConvexStorage(h, {
      posted: async () => {
        const [row] = await h.rows("objects");
        await h.inComponent((ctx) =>
          ctx.db.patch(row?._id as string, { status: "deleting" }),
        );
      },
    });
    await expect(
      h.t.action((ctx) =>
        h.objects.put(ctx, {
          store: "files",
          owner: "user_1",
          contentType: "text/plain",
          body: "hello",
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
    expect(await appFileIds(h)).toEqual([seeded]);
  });

  test("a put that fails verification deletes its own file", async () => {
    const h = setup({ files: app });
    const seeded = await storeInApp(h, "nobody's");
    // The backend kept fewer bytes than were sent.
    serveConvexStorage(h, { stored: (sent) => sent.slice(0, 3) });
    await expect(
      h.t.action((ctx) =>
        h.objects.put(ctx, {
          store: "files",
          owner: "user_1",
          contentType: "text/plain",
          body: "hello",
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "PROVIDER" } });
    const [row] = (await h.rows("objects")) as Row[];
    expect(row).toMatchObject({
      status: "failed",
      origin: "put",
      failure: "3 bytes stored, 5 written",
    });
    expect(await appFileIds(h)).toContain(row?.key);
    await h.settle();
    expect(await appFileIds(h)).toEqual([seeded]);
  });

  test("a put swept with invalid bytes deletes the file it wrote", async () => {
    const h = setup({ files: { ...app, maxSize: 5, pendingTtl: "1h" } });
    const seeded = await storeInApp(h, "nobody's");
    // The backend keeps other bytes than were sent, and the put's action
    // dies once the file is recorded, before it settles: the sweep finds it.
    serveConvexStorage(h, { stored: () => new Blob(["toolong!"]) });
    vi.spyOn(
      serverModule.settlePut as unknown as { _handler: () => unknown },
      "_handler",
    ).mockRejectedValue(new Error("the action died"));
    await expect(
      h.t.action((ctx) =>
        h.objects.put(ctx, {
          store: "files",
          owner: "user_1",
          contentType: "text/plain",
          body: "hello",
        }),
      ),
    ).rejects.toThrow();
    const [row] = (await h.rows("objects")) as Row[];
    expect(row).toMatchObject({ status: "pending", origin: "put" });
    const written = row?.key as string;
    expect(await appFileIds(h)).toEqual([seeded, written].sort());
    await h.advance(2 * HOUR);
    expect(await h.row(row?._id as string)).toBeNull();
    expect(await appFileIds(h)).toEqual([seeded]);
  });

  test("a put never records a file it wrote that another app store's row claims, and leaves it", async () => {
    const h = setup({ files: app, other: app });
    const y = await readyIn(h, "other", "world");
    serveConvexStorage(h, {
      // A claim racing the put: the new file is another row's before the put records it.
      posted: async (storageId) => {
        await h.inComponent((ctx) => ctx.db.patch(y.id, { key: storageId }));
      },
    });
    await expect(
      h.t.action((ctx) =>
        h.objects.put(ctx, {
          store: "files",
          owner: "user_1",
          contentType: "text/plain",
          body: "hello",
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
    const put = (await h.rows("objects")).find((r) => r.store === "files");
    expect(put).toMatchObject({ status: "failed" });
    expect(put?.key).toBeUndefined();
    const claimed = (await h.row(y.id))?.key as string;
    await h.settle();
    expect(await appFileIds(h)).toContain(claimed);
  });

  test("a streamed copy into an app store whose destination row moved on deletes the file it wrote", async () => {
    const h = setup({ files: minio, media: app });
    const seeded = await storeInApp(h, "nobody's");
    const { id } = await h.ready({ contentType: "text/plain" }, "hello");
    const written: string[] = [];
    serveConvexStorage(h, {
      posted: async (storageId) => {
        written.push(storageId);
        const dest = (await h.rows("objects")).find((r) => r.store === "media");
        await h.inComponent((ctx) =>
          ctx.db.patch(dest?._id as string, { status: "deleting" }),
        );
      },
    });
    await h.t.run((ctx) =>
      h.objects.copy(ctx, { from: id, to: { store: "media" } }),
    );
    await h.settle();
    expect(written.length).toBeGreaterThan(0);
    expect(await appFileIds(h)).toEqual([seeded]);
  });
});

/** completeUpload's refusal of a row that awaits no caller's upload. */
const refused = (id: string) => ({
  data: {
    code: "NOT_FOUND",
    message: `no pending upload or replacement with id ${id}`,
  },
});

describe("completeUpload completes only an upload", () => {
  test("a put in flight on an app store can't be completed with another file's id, which is never deleted", async () => {
    const h = setup({ files: { ...app, accept: ["text/plain"] } });
    let reached!: () => void;
    const atPost = new Promise<void>((r) => {
      reached = r;
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    serveConvexStorage(h, {
      posted: async () => {
        reached();
        await gate;
      },
    });
    const put = h.t.action((ctx) =>
      h.objects.put(ctx, {
        store: "files",
        owner: "user_1",
        contentType: "text/plain",
        body: "hello",
      }),
    );
    await atPost;
    // Another feature's file, stored after the put's row was created.
    const victim = await storeInApp(h, "someone else's", "image/png");
    const [row] = (await h.rows("objects")) as Row[];
    const id = row?._id as string;
    expect(row).toMatchObject({ status: "pending", origin: "put" });
    await expect(complete(h, id as ObjectId, victim)).rejects.toMatchObject(
      refused(id),
    );
    release();
    await put;
    await h.settle();
    expect(await h.row(id)).toMatchObject({ status: "ready" });
    expect((await h.row(id))?.key).not.toBe(victim);
    expect(await appFileIds(h)).toContain(victim);
  });

  test("a put's replacement of an S3 key a crashed action left can't be completed by a caller, and the sweep still settles it", async () => {
    const h = setup({ files: { ...minio, pendingTtl: "1h" } });
    const { id } = await h.ready(
      { key: "a.txt", contentType: "text/plain" },
      "old!",
    );
    // The put's action dies once its bytes are written, before it settles.
    vi.spyOn(
      serverModule.settlePut as unknown as { _handler: () => unknown },
      "_handler",
    ).mockRejectedValue(new Error("the action died"));
    await expect(
      h.t.action((ctx) =>
        h.objects.put(ctx, {
          store: "files",
          key: "a.txt",
          owner: "user_1",
          contentType: "text/plain",
          body: "hello",
        }),
      ),
    ).rejects.toThrow();
    vi.restoreAllMocks();
    const row = await h.row(id);
    const replacing = (r: Row | null) => r?.replacing as Row | undefined;
    expect(row).toMatchObject({
      status: "replacing",
      replacing: { key: "a.txt" },
    });
    expect(replacing(row)?.completedBy).toBeUndefined();
    await expect(
      h.t.run((ctx) => h.objects.completeUpload(ctx, { id })),
    ).rejects.toMatchObject(refused(id));
    expect(replacing(await h.row(id))?.completedBy).toBeUndefined();
    await h.advance(2 * HOUR);
    const settled = await h.row(id);
    expect(settled).toMatchObject({ status: "ready", key: "a.txt", size: 5 });
    expect(settled?.replacing).toBeUndefined();
  });

  test.each(["copy", "url"] as const)(
    "a %s's pending destination is refused",
    async (origin) => {
      const h = setup({ files: minio });
      const { id } = await createIn(h, "files", 5);
      // As a transfer registers its destination: held by the job.
      await h.inComponent((ctx) =>
        ctx.db.patch(id, { origin, completedBy: "app" }),
      );
      await expect(
        h.t.run((ctx) => h.objects.completeUpload(ctx, { id })),
      ).rejects.toMatchObject(refused(id));
    },
  );
});

describe.each([
  { kind: "an S3 store", files: minio },
  { kind: "a Convex store", files: { provider: "convex" as const } },
  { kind: "an app store", files: app },
])("on $kind, a put a crashed action left", ({ files }) => {
  test("can't be completed by a caller, and the sweep still settles it", async () => {
    const h = setup({ files: { ...files, pendingTtl: "1h" } });
    const s3 = files.provider === "minio";
    if (!s3) serveConvexStorage(h);
    // The put's action dies once its bytes are written, before it settles.
    vi.spyOn(
      serverModule.settlePut as unknown as { _handler: () => unknown },
      "_handler",
    ).mockRejectedValue(new Error("the action died"));
    await expect(
      h.t.action((ctx) =>
        h.objects.put(ctx, {
          store: "files",
          owner: "user_1",
          contentType: "text/plain",
          body: "hello",
        }),
      ),
    ).rejects.toThrow();
    vi.restoreAllMocks();
    const [row] = (await h.rows("objects")) as Row[];
    const id = row?._id as string;
    expect(row).toMatchObject({ status: "pending", origin: "put" });
    expect(row?.completedBy).toBeUndefined();
    const storageId = s3
      ? undefined
      : files.provider === "convex"
        ? await storeInComponent(h, "other")
        : await storeInApp(h, "other");
    await expect(
      h.t.run((ctx) =>
        h.objects.completeUpload(ctx, {
          id: id as ObjectId,
          ...(storageId === undefined ? {} : { storageId }),
        }),
      ),
    ).rejects.toMatchObject(refused(id));
    await h.advance(2 * HOUR);
    expect(await h.row(id)).toMatchObject({ status: "ready", key: row?.key });
  });
});

describe("an app key another app store's row holds is never deleted", () => {
  test("a delete leaves a file another app store's row also claims", async () => {
    const h = setup({ files: app, other: app });
    const x = await readyIn(h, "files", "hello");
    const y = await readyIn(h, "other", "world");
    // Two rows claiming one file: what every check upstream prevents.
    await h.inComponent((ctx) => ctx.db.patch(y.id, { key: x.storageId }));
    await h.t.run((ctx) => h.objects.delete(ctx, x.id));
    await h.settle();
    expect(await h.row(x.id)).toMatchObject({ status: "deleted" });
    expect(await appFileIds(h)).toContain(x.storageId);
  });

  test("a stray whose file another app store's row holds is dropped, its file kept", async () => {
    const h = setup({ files: app, other: app });
    const x = await readyIn(h, "files", "hello");
    const y = await readyIn(h, "other", "world");
    await h.inComponent((ctx) =>
      ctx.db.patch(x.id, { strays: [{ key: y.storageId }] }),
    );
    await h.t.run((ctx) => h.objects.delete(ctx, x.id));
    await h.settle();
    const row = await h.row(x.id);
    expect(row).toMatchObject({ status: "deleted" });
    expect(row?.strays).toBeUndefined();
    expect(await appFileIds(h)).toEqual([y.storageId]);
  });

  test("a copy never records a file it wrote that another app store's row claims, and leaves it", async () => {
    const h = setup({ files: minio, media: app, other: app });
    const { id } = await h.ready({ contentType: "text/plain" }, "hello");
    const y = await readyIn(h, "other", "world");
    serveConvexStorage(h, {
      // A claim racing the copy: the new file is another row's before the copy records it.
      posted: async (storageId) => {
        await h.inComponent((ctx) => ctx.db.patch(y.id, { key: storageId }));
      },
    });
    await h.t.run((ctx) =>
      h.objects.copy(ctx, { from: id, to: { store: "media" } }),
    );
    await h.settle();
    const dest = (await h.rows("objects")).find((r) => r.store === "media");
    expect(dest).toMatchObject({ status: "failed" });
    expect(dest?.key).toBeUndefined();
    const claimed = (await h.row(y.id))?.key as string;
    expect(await appFileIds(h)).toContain(claimed);
  });

  test("a restore never takes a file it wrote that another app store's row claims, and leaves it", async () => {
    const h = setup({ files: app, other: app });
    const x = await readyIn(h, "files", "hello");
    const y = await readyIn(h, "other", "world");
    serveConvexStorage(h, {
      posted: async (storageId) => {
        await h.inComponent((ctx) => ctx.db.patch(y.id, { key: storageId }));
      },
      respond: (url) =>
        url === "https://source.example/a.txt"
          ? new Response("again", {
              headers: { "content-length": "5", "content-type": "text/plain" },
            })
          : undefined,
    });
    await expect(
      h.t.action((ctx) =>
        h.objects.restoreFromUrl(ctx, x.id, {
          url: "https://source.example/a.txt",
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
    expect(await h.row(x.id)).toMatchObject({
      status: "ready",
      key: x.storageId,
    });
    const claimed = (await h.row(y.id))?.key as string;
    await h.settle();
    expect(await appFileIds(h)).toContain(claimed);
    expect(await appFileIds(h)).toContain(x.storageId);
  });

  test("a create from a URL never records a file it wrote that another app store's row claims, and leaves it", async () => {
    const h = setup({ files: app, other: app });
    const y = await readyIn(h, "other", "world");
    serveConvexStorage(h, {
      posted: async (storageId) => {
        await h.inComponent((ctx) => ctx.db.patch(y.id, { key: storageId }));
      },
      respond: (url) =>
        url === "https://source.example/a.txt"
          ? new Response("fresh", {
              headers: { "content-length": "5", "content-type": "text/plain" },
            })
          : undefined,
    });
    await expect(
      h.t.action((ctx) =>
        h.objects.createFromUrl(ctx, {
          store: "files",
          owner: "user_1",
          url: "https://source.example/a.txt",
          contentType: "text/plain",
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
    const dest = (await h.rows("objects")).find((r) => r.store === "files");
    expect(dest).toMatchObject({ status: "failed" });
    expect(dest?.key).toBeUndefined();
    const claimed = (await h.row(y.id))?.key as string;
    await h.settle();
    expect(await appFileIds(h)).toContain(claimed);
  });
});

describe("a Convex store records the files it writes as before", () => {
  test("a copy records the file it wrote even when another row claims it", async () => {
    const h = setup({ files: minio, media: { provider: "convex" } });
    const { id } = await h.ready({ contentType: "text/plain" }, "hello");
    const y = await readyIn(h, "media", "world", { put: storeInComponent });
    let written = "";
    serveConvexStorage(h, {
      posted: async (storageId) => {
        written = storageId;
        await h.inComponent((ctx) => ctx.db.patch(y.id, { key: storageId }));
      },
    });
    await h.t.run((ctx) =>
      h.objects.copy(ctx, { from: id, to: { store: "media" } }),
    );
    await h.settle();
    const dest = (await h.rows("objects")).find(
      (r) => r.store === "media" && r._id !== y.id,
    );
    // Recorded, then refused by verification (the key is the other row's).
    expect(dest).toMatchObject({
      status: "failed",
      key: written,
      failure: `key "${written}" is held by another object`,
    });
  });
});

describe.each([
  { kind: "an S3 store", files: minio },
  { kind: "a Convex store", files: { provider: "convex" as const } },
])("$kind deletes as before", ({ files }) => {
  const convex = files.provider === "convex";

  /** What the store holds: the fake bucket's keys, or the component's files. */
  const held = async (h: Harness) =>
    convex
      ? (
          await h.inComponent<Row[]>((ctx) =>
            ctx.db.system.query("_storage").collect(),
          )
        )
          .map((f) => f._id)
          .sort()
      : [...h.fake.objects.keys()].sort();

  /** Sends `body` for upload `id` and reports it; returns its key. */
  async function send(
    h: Harness,
    id: ObjectId,
    body: string,
    type = "text/plain",
  ): Promise<string> {
    if (convex) {
      const storageId = await h.inComponent<string>((ctx) =>
        ctx.storage.store(new Blob([body], { type })),
      );
      await complete(h, id, storageId);
      return storageId;
    }
    const row = await h.row(id);
    const key =
      (row?.replacing as { key?: string } | undefined)?.key ?? row?.key;
    await h.upload(key as string, body, type);
    await h.t.run((ctx) => h.objects.completeUpload(ctx, { id }));
    return key as string;
  }

  test("an upload too large fails and its bytes are deleted", async () => {
    const h = setup({ files: { ...files, maxSize: 4 } });
    const { id } = await createIn(h, "files", 4);
    await send(h, id, "hello");
    await h.settle();
    expect(await h.row(id)).toMatchObject({
      status: "failed",
      failure: `5 bytes is over store "files"'s limit of 4`,
    });
    expect(await held(h)).toEqual([]);
  });

  test("a failed replacement's bytes are deleted, the old version kept", async () => {
    const h = setup({ files: { ...files, maxSize: 5 } });
    const { id } = await createIn(h, "files", 5);
    const old = await send(h, id, "hello");
    await h.settle();
    await replace(h, id, 5);
    await send(h, id, "toolong!");
    await h.settle();
    expect(await h.row(id)).toMatchObject({
      status: "ready",
      key: old,
      failure: `the replace failed: 8 bytes is over store "files"'s limit of 5`,
    });
    await h.advance(2 * 24 * HOUR);
    expect(await held(h)).toEqual([old]);
  });

  test("a delete of an upload completed but not verified deletes its bytes", async () => {
    const h = setup({ files });
    const { id } = await createIn(h, "files", 5);
    await send(h, id, "hello");
    await h.t.run((ctx) => h.objects.delete(ctx, id));
    await h.settle();
    expect(await h.row(id)).toMatchObject({ status: "deleted" });
    expect(await held(h)).toEqual([]);
  });

  test("a delete while a completed replacement awaits verification deletes both versions", async () => {
    const h = setup({ files });
    const { id } = await createIn(h, "files", 5);
    await send(h, id, "hello");
    await h.settle();
    await replace(h, id, 6);
    await send(h, id, "second");
    await h.t.run((ctx) => h.objects.delete(ctx, id));
    await h.advance(2 * 24 * HOUR);
    expect(await h.row(id)).toMatchObject({ status: "deleted" });
    expect(await held(h)).toEqual([]);
  });
});
