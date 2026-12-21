/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as appStorageModule from "../../test/app/appStorage.js";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, minio, NOW, type Row, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";
import type { ObjectId } from "../shared/types.js";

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
  storage: {
    store(blob: Blob): Promise<string>;
    get(id: string): Promise<Blob | null>;
    getUrl(id: string): Promise<string | null>;
  };
};

/**
 * Runs `fn` in the app, even when called from inside a component's
 * function: `t.run` runs in the caller's component, so a `fetch` stub the
 * component's action calls names the app (the root component) explicitly.
 */
const inApp = <T>(h: Harness, fn: (ctx: AppCtx) => Promise<T>) =>
  (
    h.t as unknown as {
      runInComponent(path: string, fn: (ctx: AppCtx) => Promise<T>): Promise<T>;
    }
  ).runInComponent("", fn);

/** The app's own `_storage` rows. */
const appFiles = (h: Harness) =>
  h.t.run(
    async (ctx) =>
      (await ctx.db.system.query("_storage").collect()) as unknown as Row[],
  );

/** A file stored in the app's own storage, as the browser's POST to its upload URL would. */
const storeInApp = (h: Harness, body: string, type = "text/plain") =>
  h.t.run((ctx) => ctx.storage.store(new Blob([body], { type })));

/** A file stored in the component's own storage. */
const storeInComponent = (h: Harness, body: string, type = "text/plain") =>
  h.inComponent<string>((ctx) => ctx.storage.store(new Blob([body], { type })));

/** A `pending` upload in `store`, made from a mutation. */
const createIn = (h: Harness, store: string, size = 5) =>
  h.t.run((ctx) =>
    h.objects.createUpload(ctx, {
      store,
      owner: "user_1",
      contentType: "text/plain",
      size,
    }),
  );

const complete = (h: Harness, id: ObjectId, storageId: string) =>
  h.t.run((ctx) => h.objects.completeUpload(ctx, { id, storageId }));

/** A `ready` object in `store` whose file was stored by `put` (the app's or the component's storage). */
async function readyIn(
  h: Harness,
  store: string,
  body: string,
  put: (h: Harness, body: string) => Promise<string>,
) {
  const { id } = await createIn(h, store, body.length);
  const storageId = await put(h, body);
  await complete(h, id, storageId);
  await h.settle();
  return { id, storageId };
}

describe("an app store", () => {
  test("createUpload from a mutation returns the app's upload URL, without credentials or the orphan sweep", async () => {
    const h = setup({ files: app });
    const { id, target } = await createIn(h, "files");
    expect(target).toEqual({ kind: "convex", url: expect.any(String) });
    expect(await h.row(id)).toMatchObject({ status: "pending" });
    expect((await h.row(id))?.key).toBeUndefined();
    expect(script.calls).toEqual([]);
    expect(await h.rows("storageSweep")).toEqual([]);
  });

  test("a stored file completed by its id is verified ready, keyed by that id", async () => {
    const h = setup({ files: app });
    const { id, storageId } = await readyIn(h, "files", "hello", storeInApp);
    const [file] = await appFiles(h);
    expect(await h.row(id)).toMatchObject({
      status: "ready",
      key: storageId,
      size: 5,
      etag: file?.sha256,
    });
    expect(script.uploaded).toMatchObject([{ id, key: storageId, size: 5 }]);
    expect(script.calls).toEqual([]);
  });

  test("downloadUrl is the app's own serving URL for the file; a ttl is CAPABILITY expiringLinks", async () => {
    const h = setup({ files: app });
    const { id, storageId } = await readyIn(h, "files", "hello", storeInApp);
    const own = await h.t.run((ctx) => ctx.storage.getUrl(storageId));
    expect(own).toEqual(expect.any(String));
    expect(await h.t.run((ctx) => h.objects.downloadUrl(ctx, id))).toBe(own);
    await expect(
      h.t.run((ctx) => h.objects.downloadUrl(ctx, id, { ttl: 60 })),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "expiringLinks" },
    });
    await expect(
      h.t.run((ctx) => h.objects.downloadUrls(ctx, [id], { ttl: 60 })),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "expiringLinks" },
    });
  });

  test("downloadUrls over mixed refs reads each app store's links with one fileUrls call", async () => {
    const h = setup({
      a: app,
      b: app,
      media: { provider: "convex" },
      files: minio,
    });
    const a1 = await readyIn(h, "a", "one", storeInApp);
    const a2 = await readyIn(h, "a", "two", storeInApp);
    const gone = await readyIn(h, "a", "gone", storeInApp);
    const b1 = await readyIn(h, "b", "three", storeInApp);
    const m1 = await readyIn(h, "media", "four", storeInComponent);
    const s1 = await h.ready({ size: 4 }, "five");
    await h.t.run((ctx) => ctx.storage.delete(gone.storageId as never));
    const own = async (storageId: string) =>
      await h.t.run((ctx) => ctx.storage.getUrl(storageId));
    const handler = vi.spyOn(
      appStorageModule.fileUrls as unknown as { _handler: () => unknown },
      "_handler",
    );
    const links = await h.t.run((ctx) =>
      h.objects.downloadUrls(ctx, [
        a1.id,
        b1.id,
        m1.id,
        s1.id as ObjectId,
        a2.id,
        gone.id,
        { store: "a", key: "nothing-here" },
      ]),
    );
    expect(links).toEqual([
      await own(a1.storageId),
      await own(b1.storageId),
      expect.any(String),
      expect.stringContaining(s1.key),
      await own(a2.storageId),
      null,
      null,
    ]);
    expect(links[2]).not.toBe(links[0]);
    // One call for store a (three keys), one for store b.
    expect(handler).toHaveBeenCalledTimes(2);
    const asked = handler.mock.calls.map(
      (c) => (c as unknown as [unknown, { ids: string[] }])[1].ids,
    );
    expect(asked).toEqual(
      expect.arrayContaining([
        [a1.storageId, a2.storageId, gone.storageId],
        [b1.storageId],
      ]),
    );
  });

  test("completeUpload refuses a file stored before the upload, one another app store holds, and a missing one", async () => {
    const h = setup({ a: app, b: app });
    const early = await storeInApp(h, "early");
    vi.setSystemTime(NOW + 60_000);
    const before = await createIn(h, "a");
    await expect(complete(h, before.id, early)).rejects.toMatchObject({
      data: { code: "KEY_INVALID" },
    });

    const other = await createIn(h, "b");
    const held = await readyIn(h, "a", "hello", storeInApp);
    await expect(complete(h, other.id, held.storageId)).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });

    const removed = await storeInApp(h, "removed");
    await h.t.run((ctx) => ctx.storage.delete(removed as never));
    await expect(complete(h, other.id, removed)).rejects.toMatchObject({
      data: { code: "NOT_FOUND" },
    });
    await expect(complete(h, other.id, "not-an-id")).rejects.toMatchObject({
      data: { code: "NOT_FOUND" },
    });
    expect(await h.row(other.id)).toMatchObject({ status: "pending" });
  });

  test("a convex store and an app store each hold the same id string without colliding", async () => {
    const h = setup({ files: app, media: { provider: "convex" } });
    const m = await createIn(h, "media", 11);
    const a = await createIn(h, "files", 6);
    const componentId = await storeInComponent(h, "component's");
    // Two storages, one id string: convex-test numbers each database's
    // documents from one counter, so the app's files are padded up to it.
    let appId = await storeInApp(h, "app's!");
    while (appId < componentId) appId = await storeInApp(h, "app's!");
    expect(appId).toBe(componentId);
    await complete(h, m.id, componentId);
    await h.settle();
    await complete(h, a.id, appId);
    await h.settle();
    expect(await h.row(m.id)).toMatchObject({ status: "ready", size: 11 });
    expect(await h.row(a.id)).toMatchObject({ status: "ready", size: 6 });
    const [m1, a1] = await h.t.run((ctx) =>
      h.objects.downloadUrls(ctx, [m.id, a.id]),
    );
    expect(a1).toBe(await h.t.run((ctx) => ctx.storage.getUrl(appId)));
    expect(m1).not.toBe(a1);
  });

  test("the same id string in the opposite order: the app row first, then the component row", async () => {
    const h = setup({ files: app, media: { provider: "convex" } });
    const a = await createIn(h, "files", 6);
    const m = await createIn(h, "media", 11);
    const componentId = await storeInComponent(h, "component's");
    let appId = await storeInApp(h, "app's!");
    while (appId < componentId) appId = await storeInApp(h, "app's!");
    expect(appId).toBe(componentId);
    await complete(h, a.id, appId);
    await h.settle();
    await complete(h, m.id, componentId);
    await h.settle();
    expect(await h.row(a.id)).toMatchObject({ status: "ready", size: 6 });
    expect(await h.row(m.id)).toMatchObject({ status: "ready", size: 11 });
    const [a1, m1] = await h.t.run((ctx) =>
      h.objects.downloadUrls(ctx, [a.id, m.id]),
    );
    expect(a1).toBe(await h.t.run((ctx) => ctx.storage.getUrl(appId)));
    expect(m1).not.toBe(a1);
  });

  test("the orphan sweep never touches the app's storage", async () => {
    const h = setup({
      files: { ...app, pendingTtl: "1h" },
      media: { provider: "convex", pendingTtl: "1h" },
    });
    // An app upload alone never starts the sweep.
    await createIn(h, "files");
    expect(await h.rows("storageSweep")).toEqual([]);
    const unregistered = await storeInApp(h, "nobody claims me");
    // A Convex store's upload starts it, over the component's storage.
    await createIn(h, "media");
    expect(await h.rows("storageSweep")).toHaveLength(1);
    // Past every horizon, with every scheduled function drained.
    await h.advance(7 * 24 * HOUR);
    expect((await appFiles(h)).map((f) => f._id)).toEqual([unregistered]);
  });

  test("check passes, probing with a file it reads and deletes by its storage id", async () => {
    const h = setup({ files: app });
    const posted: string[] = [];
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "POST") {
          const type = new Headers(init.headers).get("content-type") ?? "";
          const bytes = await new Response(init.body as BodyInit).blob();
          const storageId = await inApp(h, (ctx) =>
            ctx.storage.store(new Blob([bytes], { type })),
          );
          posted.push(storageId);
          return Response.json({ storageId });
        }
        const files = await inApp(h, (ctx) =>
          ctx.db.system.query("_storage").collect(),
        );
        for (const f of files) {
          const served = await inApp(h, (ctx) => ctx.storage.getUrl(f._id));
          if (served === url) {
            // A function returns bytes, not a Blob.
            const bytes = await inApp(
              h,
              async (ctx) =>
                await (await ctx.storage.get(f._id))?.arrayBuffer(),
            );
            return new Response(bytes);
          }
        }
        return new Response(null, { status: 404 });
      },
    );
    const report = await h.t.action((ctx) =>
      h.objects.check(ctx, { store: "files", origins: [] }),
    );
    expect(report.ok, JSON.stringify(report.checks)).toBe(true);
    const detail = Object.fromEntries(
      report.checks.map((c) => [c.name, c.detail]),
    );
    expect(detail).toMatchObject({
      credentials: "not needed: the app's Convex file storage",
      bucket: "the app's Convex file storage is reachable",
      write: "wrote the probe object",
      read: "read the probe object back",
      delete: "deleted the probe object",
      clock: "not applicable: Convex file storage",
    });
    expect(posted).toHaveLength(1);
    expect(await appFiles(h)).toEqual([]);
    expect(script.calls).toEqual([]);
  });
});

describe("register", () => {
  const reg = (
    h: Harness,
    input: Partial<Parameters<Harness["objects"]["register"]>[1]> & {
      key: string;
    },
  ) =>
    h.t.run((ctx) =>
      h.objects.register(ctx, {
        store: "files",
        owner: "user_1",
        ...input,
      }),
    );

  const usageOf = (h: Harness, owner = "user_1") =>
    h.t.run((ctx) => h.objects.usage(ctx, { store: "files", owner }));

  test("registers a stored file as a ready, adopted object with its own size, hash, type and creation time", async () => {
    const h = setup({ files: app });
    const key = await storeInApp(h, "hello", "image/png");
    const [file] = await appFiles(h);
    const id = await reg(h, { key, tenant: "t1", metadata: { a: 1 } });
    expect(await h.row(id)).toMatchObject({
      store: "files",
      key,
      owner: "user_1",
      tenant: "t1",
      status: "ready",
      origin: "adopted",
      componentKey: true,
      size: 5,
      etag: file?.sha256,
      contentType: "image/png",
      metadata: { a: 1 },
      createdAt: expect.any(Number),
      readyAt: file?._creationTime,
    });
    expect(
      await h.t.run((ctx) =>
        h.objects.get(ctx, { store: "files", key, tenant: "t1" }),
      ),
    ).toMatchObject({ id, status: "ready" });
    await h.settle();
    expect(script.uploaded).toEqual([]);
    expect(await appFiles(h)).toHaveLength(1);
  });

  test("a file without a type registers without one", async () => {
    const h = setup({ files: app });
    const key = await h.t.run((ctx) => ctx.storage.store(new Blob(["raw"])));
    const id = await reg(h, { key });
    expect((await h.row(id))?.contentType).toBeUndefined();
    expect(await h.row(id)).toMatchObject({ status: "ready", size: 3 });
  });

  test("counts against the quota, and a refused register reserves nothing", async () => {
    const h = setup({
      files: { ...app, quota: { perOwner: { count: 1, bytes: 100 } } },
    });
    const a = await storeInApp(h, "hello");
    const b = await storeInApp(h, "world");
    await reg(h, { key: a });
    expect(await usageOf(h)).toMatchObject({
      owner: { bytes: 5, count: 1 },
    });
    await expect(reg(h, { key: b })).rejects.toMatchObject({
      data: { code: "QUOTA" },
    });
    expect(await usageOf(h)).toMatchObject({
      owner: { bytes: 5, count: 1 },
    });
    expect((await appFiles(h)).map((f) => f._id).sort()).toEqual([a, b].sort());
    expect(await h.rows("objects")).toHaveLength(1);
  });

  test("each refusal comes in contract order and the file survives every one", async () => {
    const h = setup({
      files: { ...app, maxSize: 4, accept: ["image/png"] },
      other: app,
      media: { provider: "convex" },
      plain: { provider: "s3", bucket: "b", region: "r" } as never,
    });
    const big = await storeInApp(h, "hello", "image/png");
    const wrong = await storeInApp(h, "abc", "text/plain");
    const none = await h.t.run((ctx) => ctx.storage.store(new Blob(["abc"])));
    const ok = await storeInApp(h, "abc", "image/png");
    const survive = async () =>
      expect((await appFiles(h)).map((f) => f._id).sort()).toEqual(
        [big, wrong, none, ok].sort(),
      );

    await expect(reg(h, { store: "nope", key: ok })).rejects.toMatchObject({
      data: { code: "NOT_FOUND" },
    });
    await expect(reg(h, { store: "media", key: ok })).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "register" },
    });
    await expect(reg(h, { store: "plain", key: ok })).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "register" },
    });
    // A bad expiry is refused before the file is looked up.
    await expect(
      reg(h, { key: "not-an-id", expiresAt: Number.NaN }),
    ).rejects.toThrow("expiresAt must be a finite time");
    await expect(reg(h, { key: "not-an-id" })).rejects.toMatchObject({
      data: {
        code: "NOT_FOUND",
        message: expect.stringContaining(
          "no file with id not-an-id in the app's storage",
        ),
      },
    });
    await expect(reg(h, { key: big })).rejects.toMatchObject({
      data: { code: "TOO_LARGE" },
    });
    await expect(reg(h, { key: wrong })).rejects.toMatchObject({
      data: { code: "TYPE_REFUSED" },
    });
    await expect(reg(h, { key: none })).rejects.toMatchObject({
      data: { code: "TYPE_REFUSED" },
    });
    await survive();
    expect(await h.rows("objects")).toEqual([]);
    // A file another store holds is KEY_TAKEN before its size or type are judged.
    await reg(h, { store: "other", key: big });
    await expect(reg(h, { key: big })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    await reg(h, { key: ok });
    await expect(reg(h, { key: ok })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    await survive();
  });

  test("a removed file is NOT_FOUND", async () => {
    const h = setup({ files: { ...app, maxSize: 4 }, other: app });
    const gone = await storeInApp(h, "x");
    await h.t.run((ctx) => ctx.storage.delete(gone as never));
    await expect(reg(h, { key: gone })).rejects.toMatchObject({
      data: { code: "NOT_FOUND" },
    });
  });

  test("a stored type that is malformed is treated as none", async () => {
    const h = setup({ files: app, strict: { ...app, accept: ["image/*"] } });
    const key = await storeInApp(h, "abc", "not a type");
    await expect(reg(h, { store: "strict", key })).rejects.toMatchObject({
      data: { code: "TYPE_REFUSED" },
    });
    const id = await reg(h, { key });
    expect((await h.row(id))?.contentType).toBeUndefined();
  });

  test("a key held in another app store, or by an open replacement, is KEY_TAKEN", async () => {
    const h = setup({ files: app, other: app });
    const { storageId } = await readyIn(h, "files", "hello", storeInApp);
    await expect(
      reg(h, { store: "other", key: storageId }),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });

    // An open replacement's key: its file was reported and is being verified.
    const { id } = await readyIn(h, "files", "first", storeInApp);
    const { id: same } = await h.t.run((ctx) =>
      h.objects.replace(ctx, id, { contentType: "text/plain", size: 6 }),
    );
    expect(same).toBe(id);
    const next = await storeInApp(h, "second");
    await complete(h, id, next);
    expect((await h.row(id))?.replacing).toMatchObject({ key: next });
    await expect(reg(h, { store: "other", key: next })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    expect(await appFiles(h)).toHaveLength(3);
  });

  test("expiresAt deletes the object and its file then; expireAfter does not apply", async () => {
    const h = setup({ files: { ...app, expireAfter: "1h" } });
    const a = await storeInApp(h, "keep");
    const b = await storeInApp(h, "go");
    const kept = await reg(h, { key: a });
    const expiring = await reg(h, { key: b, expiresAt: NOW + 2 * HOUR });
    expect((await h.row(kept))?.expiresAt).toBeUndefined();
    await h.advance(HOUR + 60_000);
    expect(await h.row(kept)).toMatchObject({ status: "ready" });
    expect(await h.row(expiring)).toMatchObject({ status: "ready" });
    await h.advance(2 * HOUR);
    expect(await h.row(expiring)).toMatchObject({ status: "deleted" });
    expect((await appFiles(h)).map((f) => f._id)).toEqual([a]);
    expect(script.deleted).toHaveLength(1);
  });

  test("works from an action", async () => {
    const h = setup({ files: app });
    const key = await storeInApp(h, "hello");
    const id = await h.t.action((ctx) =>
      h.objects.register(ctx, { store: "files", key, owner: "user_1" }),
    );
    expect(await h.row(id)).toMatchObject({ status: "ready", key });
  });

  test("put({ key }) on a registered app key is KEY_TAKEN", async () => {
    const h = setup({ files: app });
    const key = await storeInApp(h, "hello");
    await reg(h, { key });
    await expect(
      h.t.action((ctx) =>
        h.objects.put(ctx, {
          store: "files",
          key,
          owner: "user_1",
          contentType: "text/plain",
          body: "again",
        } as never),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
  });

  test("a registered file is downloadable and deleted with its object", async () => {
    const h = setup({ files: app });
    const key = await storeInApp(h, "hello");
    const id = await reg(h, { key });
    expect(await h.t.run((ctx) => h.objects.downloadUrl(ctx, id))).toBe(
      await h.t.run((ctx) => ctx.storage.getUrl(key)),
    );
    await h.t.run((ctx) => h.objects.delete(ctx, id));
    await h.settle();
    expect(await appFiles(h)).toEqual([]);
  });
});
