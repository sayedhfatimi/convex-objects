/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as appStorageModule from "../../test/app/appStorage.js";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, minio, NOW, type Row, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";
import type { ObjectId } from "../shared/types.js";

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

const app = { provider: "app" as const };

type Harness = ReturnType<typeof setup>;

type AppCtx = {
  db: { system: { query(table: "_storage"): { collect(): Promise<Row[]> } } };
  storage: { store(blob: Blob): Promise<string> };
};

/** Runs `fn` in the app, even from inside a component's action (a `fetch` stub). */
const inApp = <T>(h: Harness, fn: (ctx: AppCtx) => Promise<T>) =>
  (
    h.t as unknown as {
      runInComponent(path: string, fn: (ctx: AppCtx) => Promise<T>): Promise<T>;
    }
  ).runInComponent("", fn);

/** The ids of the app's own files, sorted. */
const appFiles = async (h: Harness) =>
  (
    await inApp(
      h,
      async (ctx) => await ctx.db.system.query("_storage").collect(),
    )
  )
    .map((f) => f._id)
    .sort();

/** A file stored in the app's own storage, as the browser's POST to its upload URL would. */
const storeInApp = (h: Harness, body: string, type = "text/plain") =>
  h.t.run((ctx) => ctx.storage.store(new Blob([body], { type })));

/** A `pending` upload in `store`, made from a mutation. */
const createIn = (
  h: Harness,
  store: string,
  size: number,
  o: { contentType?: string; expiresAt?: number } = {},
) =>
  h.t.run((ctx) =>
    h.objects.createUpload(ctx, {
      store,
      owner: "user_1",
      contentType: o.contentType ?? "text/plain",
      size,
      ...(o.expiresAt === undefined ? {} : { expiresAt: o.expiresAt }),
    }),
  );

const complete = (h: Harness, id: ObjectId, storageId: string) =>
  h.t.run((ctx) => h.objects.completeUpload(ctx, { id, storageId }));

/** A `ready` object in `store` whose file is the app's, uploaded and verified. */
async function readyIn(
  h: Harness,
  store: string,
  body: string,
  o: { expiresAt?: number } = {},
) {
  const { id } = await createIn(h, store, body.length, o);
  const storageId = await storeInApp(h, body);
  await complete(h, id, storageId);
  await h.settle();
  expect(await h.row(id)).toMatchObject({ status: "ready", key: storageId });
  return { id, storageId };
}

/** Opens a replacement of `id` (a Convex-style upload: its file is reported by id). */
const replace = (h: Harness, id: ObjectId, size: number) =>
  h.t.run((ctx) =>
    h.objects.replace(ctx, id, { contentType: "text/plain", size }),
  );

const idOf = (f: string | { storageId: string }) =>
  typeof f === "string" ? f : f.storageId;

const left = (id: string) => `; the file ${id} was left in the app's storage`;

/**
 * Serves the app's upload URLs as Convex does: a POST stores its body in
 * the app's storage and answers its storage id. `stored` may change what
 * is stored (a backend that keeps other bytes); `posted` runs after.
 */
function serveAppUploads(
  h: Harness,
  o: {
    stored?: (bytes: Blob) => Blob;
    posted?: (storageId: string) => Promise<void>;
    get?: (url: string) => Response | undefined;
  } = {},
) {
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        const type = new Headers(init.headers).get("content-type") ?? "";
        const sent = await new Response(init.body as BodyInit).blob();
        const bytes = o.stored?.(sent) ?? sent;
        const storageId = await inApp(h, (ctx) =>
          ctx.storage.store(new Blob([bytes], { type })),
        );
        await o.posted?.(storageId);
        return Response.json({ storageId });
      }
      return o.get?.(String(input)) ?? new Response(null, { status: 404 });
    },
  );
}

/** Counts the files the app's `deleteFiles` is asked to remove. */
const deletesAsked = () => {
  const handler = vi.spyOn(
    appStorageModule.deleteFiles as unknown as { _handler: () => unknown },
    "_handler",
  );
  return () =>
    handler.mock.calls.flatMap(
      (c) => (c as unknown as [unknown, { ids: string[] }])[1].ids,
    );
};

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
    expect(await appFiles(h)).toEqual([file]);
    await h.until(purgeAt + 1);
    expect(await h.row(id)).toBeNull();
    expect(await appFiles(h)).toEqual([file]);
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
    expect(await appFiles(h)).toEqual([file]);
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
    expect(await appFiles(h)).toEqual([next, old].sort());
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
    expect(await appFiles(h)).toEqual([old, next, file].sort());
  });

  test("a delete of an upload completed but not verified leaves its file", async () => {
    const h = setup({ files: app });
    const { id } = await createIn(h, "files", 5);
    const file = await storeInApp(h, "hello");
    await complete(h, id, file);
    await h.t.run((ctx) => h.objects.delete(ctx, id));
    await h.settle();
    expect(await h.row(id)).toMatchObject({ status: "deleted" });
    expect(await appFiles(h)).toEqual([file]);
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
    expect(await appFiles(h)).toEqual([next]);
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
    expect(await appFiles(h)).toEqual([next]);
    expect(script.deleted).toMatchObject([{ id, key: old }]);
  });

  test("a pending upload expiring with no key deletes nothing", async () => {
    const h = setup({ files: { ...app, pendingTtl: "1h" } });
    const seeded = await storeInApp(h, "nobody's");
    const asked = deletesAsked();
    const { id } = await createIn(h, "files", 5);
    await h.advance(2 * HOUR);
    expect(await h.row(id)).toBeNull();
    expect(await appFiles(h)).toEqual([seeded]);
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
    expect(await appFiles(h)).toEqual(
      [seeded, a, b, c, d, x].map(idOf).concat(expiring).sort(),
    );

    await h.t.run((ctx) => h.objects.delete(ctx, a.id));
    await h.settle();
    expect(await appFiles(h)).toEqual(
      [seeded, b, c, d, x].map(idOf).concat(expiring).sort(),
    );

    await h.t.action((ctx) => h.objects.deleteMany(ctx, [b.id, c.id]));
    await h.settle();
    expect(await appFiles(h)).toEqual(
      [seeded, d, x].map(idOf).concat(expiring).sort(),
    );

    await replace(h, x.id, 2);
    const x2 = await storeInApp(h, "x2");
    await complete(h, x.id, x2);
    await h.settle();
    expect(await h.row(x.id)).toMatchObject({ status: "ready", key: x2 });
    expect(await appFiles(h)).toEqual(
      [seeded, d].map(idOf).concat(expiring, x2).sort(),
    );

    await h.advance(HOUR + 60_000);
    expect(await appFiles(h)).toEqual([seeded, d].map(idOf).concat(x2).sort());

    await h.t.run((ctx) =>
      h.objects.deletePrefix(ctx, { store: "files", prefix: "" }),
    );
    await h.advance(60_000);
    expect(await appFiles(h)).toEqual([seeded]);
    const live = (await h.rows("objects")).filter(
      (r) => r.status !== "deleted",
    );
    expect(live).toEqual([]);
  }, 30_000);

  test("a put whose row moved on deletes the file it wrote", async () => {
    const h = setup({ files: app });
    const seeded = await storeInApp(h, "nobody's");
    serveAppUploads(h, {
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
    expect(await appFiles(h)).toEqual([seeded]);
  });

  test("a put that fails verification deletes its own file", async () => {
    const h = setup({ files: app });
    const seeded = await storeInApp(h, "nobody's");
    // The backend kept fewer bytes than were sent.
    serveAppUploads(h, { stored: (sent) => sent.slice(0, 3) });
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
    expect(await appFiles(h)).toContain(row?.key);
    await h.settle();
    expect(await appFiles(h)).toEqual([seeded]);
  });

  test("a streamed copy into an app store whose destination row moved on deletes the file it wrote", async () => {
    const h = setup({ files: minio, media: app });
    const seeded = await storeInApp(h, "nobody's");
    const { id } = await h.ready({ contentType: "text/plain" }, "hello");
    const written: string[] = [];
    serveAppUploads(h, {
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
    expect(await appFiles(h)).toEqual([seeded]);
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
    expect(await appFiles(h)).toContain(x.storageId);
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
    expect(await appFiles(h)).toEqual([y.storageId]);
  });

  test("a copy never records a file it wrote that another app store's row claims, and leaves it", async () => {
    const h = setup({ files: minio, media: app, other: app });
    const { id } = await h.ready({ contentType: "text/plain" }, "hello");
    const y = await readyIn(h, "other", "world");
    serveAppUploads(h, {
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
    expect(await appFiles(h)).toContain(claimed);
  });

  test("a restore never takes a file it wrote that another app store's row claims, and leaves it", async () => {
    const h = setup({ files: app, other: app });
    const x = await readyIn(h, "files", "hello");
    const y = await readyIn(h, "other", "world");
    serveAppUploads(h, {
      posted: async (storageId) => {
        await h.inComponent((ctx) => ctx.db.patch(y.id, { key: storageId }));
      },
      get: (url) =>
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
    expect(await appFiles(h)).toContain(claimed);
    expect(await appFiles(h)).toContain(x.storageId);
  });

  test("a create from a URL never records a file it wrote that another app store's row claims, and leaves it", async () => {
    const h = setup({ files: app, other: app });
    const y = await readyIn(h, "other", "world");
    serveAppUploads(h, {
      posted: async (storageId) => {
        await h.inComponent((ctx) => ctx.db.patch(y.id, { key: storageId }));
      },
      get: (url) =>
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
    expect(await appFiles(h)).toContain(claimed);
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
