/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, minio, NOW, type Row, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";
import type { ObjectId, RuntimeConfig } from "../shared/types.js";
import { ObjectsError } from "../shared/types.js";
import type { Doc } from "./_generated/dataModel.js";
import { storeOf } from "./config.js";
import { freshKey } from "./replace.js";

// Captured before any test fakes the timers: real time, for waits on work
// that completes off the fake clock (WebCrypto's digest, which every
// `Objects` call runs to hash its config).
const realSetTimeout = globalThis.setTimeout;

/**
 * Runs the fake clock until `spy` has been called, yielding a real event-loop
 * turn each step so off-clock work can finish; throws after `ms` of real
 * time. A fixed number of fake ticks is not enough on a loaded machine.
 */
async function untilCalled(spy: { mock: { calls: unknown[] } }, ms = 10_000) {
  const deadline = process.hrtime.bigint() + BigInt(ms) * 1_000_000n;
  while (spy.mock.calls.length === 0) {
    if (process.hrtime.bigint() > deadline) {
      throw new Error(`not called within ${ms} ms`);
    }
    await vi.advanceTimersByTimeAsync(1);
    await new Promise((r) => realSetTimeout(r, 0));
  }
}

/** Makes WebCrypto's digest take `ms` of real time, as on a loaded CI runner. */
const slowDigest = (ms = 100) => {
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (...a) => {
    await new Promise((r) => realSetTimeout(r, ms));
    return digest(...(a as Parameters<typeof digest>));
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetAdapters();
});

const MiB = 1024 * 1024;
const text = (bytes: Uint8Array | undefined) =>
  bytes === undefined ? undefined : new TextDecoder().decode(bytes);
const replacing = (r: Row | null) =>
  r?.replacing as { key?: string; declaredSize?: number } | undefined;

describe("replace with a component key", () => {
  test("writes a new key, keeps serving the old one until verified, then deletes the old key", async () => {
    const { t, fake, objects, row, rows, settle, ready, upload } = setup({
      files: { ...minio, keyPrefix: "u/", quota: { perOwner: { bytes: 20 } } },
    });
    const { id, key } = await ready({}, "old");
    const { id: same, target } = await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/webp", size: 9 }),
    );
    expect(same).toBe(id);
    const r = await row(id);
    const next = replacing(r)?.key as string;
    expect(next).toMatch(new RegExp(`^u/${id}\\.`));
    expect(next).not.toBe(key);
    expect(r).toMatchObject({ status: "ready", key, size: 3 });
    // A fresh key: the link can only create it, never overwrite.
    expect(target).toMatchObject({
      kind: "put",
      headers: { "if-none-match": "*", "content-length": "9" },
    });
    expect((target as { url: string }).url).toContain(`fake://put/u/${id}.`);
    // An upload link: the store's uploadTtl (15 min), not its linkTtl.
    expect((target as { url: string }).url).toContain("ttl=900&");
    // The larger of the two sizes is held meanwhile.
    expect(await rows("usage")).toMatchObject([{ bytes: 9, count: 1 }]);
    // Still serving the old version.
    const link = await t.run((ctx) => objects.downloadUrl(ctx, id));
    expect(link).toContain(`fake://get/u/${id}?`);

    await upload(next, "new bytes", "image/webp");
    // Landed but unverified: links, reads and HEADs still reach the old key.
    expect(await t.run((ctx) => objects.downloadUrl(ctx, id))).toBe(link);
    expect((await t.action((ctx) => objects.read(ctx, id)))?.url).toContain(
      `fake://get/u/${id}?`,
    );
    expect(await t.action((ctx) => objects.head(ctx, id))).toMatchObject({
      size: 3,
    });
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();

    const done = await row(id);
    expect(done).toMatchObject({
      status: "ready",
      key: next,
      size: 9,
      contentType: "image/webp",
      etag: fake.objects.get(next)?.etag,
    });
    expect(done?.replacing).toBeUndefined();
    // Its old link is still live: the old key is cleaned once more then.
    expect(done?.strays).toEqual([{ key, after: expect.any(Number) }]);
    expect(fake.objects.has(key)).toBe(false);
    expect(text(fake.objects.get(next)?.body)).toBe("new bytes");
    expect(await rows("usage")).toMatchObject([{ bytes: 9, count: 1 }]);
    expect(script.uploaded).toMatchObject([
      { id, key, replaced: false },
      {
        id,
        key: next,
        size: 9,
        contentType: "image/webp",
        replaced: true,
        completedBy: "app",
      },
    ]);
  });

  test("a failed replace leaves the old version intact", async () => {
    const { t, fake, objects, row, rows, settle, ready, upload } = setup({
      files: { ...minio, quota: { perOwner: { bytes: 20 } } },
    });
    const { id, key } = await ready({}, "old");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 4 }),
    );
    const next = replacing(await row(id))?.key as string;
    await upload(next, "<x/>", "text/html");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();

    const r = await row(id);
    expect(r).toMatchObject({ status: "ready", key, size: 3 });
    expect(r?.replacing).toBeUndefined();
    expect(r?.failure).toMatch(/the replace failed: stored as text\/html/);
    expect(text(fake.objects.get(key)?.body)).toBe("old");
    expect(fake.objects.has(next)).toBe(false);
    expect(await rows("usage")).toMatchObject([{ bytes: 3, count: 1 }]);
    expect(script.uploaded).toHaveLength(1);
    // The object can be replaced again.
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 4 }),
    );
  });

  test("a replace nobody reported is swept: the new bytes are accepted", async () => {
    const { t, objects, row, until, ready, upload } = setup({
      files: { ...minio, pendingTtl: "1h" },
    });
    const { id } = await ready({}, "old");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const next = replacing(await row(id))?.key as string;
    await upload(next, "new", "image/png");
    await until(Date.now() + HOUR);
    expect(await row(id)).toMatchObject({ status: "ready", key: next });
    expect(script.uploaded.at(-1)).toMatchObject({
      replaced: true,
      completedBy: "sweep",
    });
  });

  test("a replace with nothing uploaded is dropped by the sweep, the old version untouched", async () => {
    const { t, fake, objects, row, until, ready } = setup({
      files: { ...minio, pendingTtl: "1h" },
    });
    const { id, key } = await ready({}, "old");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    await until(Date.now() + HOUR);
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready", key, size: 3 });
    expect(r?.replacing).toBeUndefined();
    expect(text(fake.objects.get(key)?.body)).toBe("old");
  });

  test("a superseding replace gets a fresh key: the first link can't reach the object, and its key is cleaned after the link expires", async () => {
    const { t, fake, objects, row, settle, advance, ready, upload } = setup({
      files: minio,
    });
    const { id, key } = await ready({}, "old");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const first = replacing(await row(id))?.key as string;
    const { target } = await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const second = replacing(await row(id))?.key as string;
    expect(second).not.toBe(first);
    expect(target).toMatchObject({ headers: { "if-none-match": "*" } });
    expect((await row(id))?.strays).toMatchObject([{ key: first }]);

    await upload(second, "two", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect(await row(id)).toMatchObject({ status: "ready", key: second });
    expect(fake.objects.has(key)).toBe(false);

    // The first link is still valid: a late PUT lands at its own key only.
    await upload(first, "one", "image/png");
    expect(text(fake.objects.get(second)?.body)).toBe("two");
    expect(fake.objects.has(first)).toBe(true);
    await advance(15 * 60_000);
    expect(fake.objects.has(first)).toBe(false);
    expect((await row(id))?.strays).toBeUndefined();
    expect(text(fake.objects.get(second)?.body)).toBe("two");
  });

  test("a key an open replacement writes to can't be taken by an app upload, and a fresh key skips keys taken", async () => {
    const { t, objects, row, ready, create, inComponent } = setup({
      files: minio,
    });
    const { id } = await ready({}, "old");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const open = replacing(await row(id))?.key as string;
    await expect(create({ key: open })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });

    // A fresh key skips one an app upload has taken.
    const other = await ready({}, "abc");
    const at = Date.now();
    const taken = `${other.id}.${at.toString(36)}`;
    await create({ key: taken });
    const fresh = await inComponent<string>(async (ctx) => {
      const [{ config }] = (await ctx.db
        .query("config")
        .collect()) as unknown as [{ config: RuntimeConfig }];
      const row = (await ctx.db.get(other.id)) as unknown as Doc<"objects">;
      return freshKey(ctx as never, storeOf(config, "files"), row, at);
    });
    expect(fresh).toBe(`${taken}-2`);
  });

  test("a replace being verified refuses another (NOT_READY)", async () => {
    const { t, objects, ready } = setup({ files: minio });
    const { id } = await ready({}, "old");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await expect(
      t.run((ctx) =>
        objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
      ),
    ).rejects.toMatchObject({ data: { code: "NOT_READY" } });
  });

  test("a previous version whose delete keeps failing is retried, and goes with the object's delete", async () => {
    const { t, fake, objects, row, settle, advance, ready, upload, dues } =
      setup({
        files: minio,
      });
    const { id, key } = await ready({}, "old");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const next = replacing(await row(id))?.key as string;
    await upload(next, "new", "image/png");
    fake.fail(
      "delete",
      5,
      new ObjectsError("PROVIDER", "InternalError", undefined, { status: 500 }),
    );
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect(await row(id)).toMatchObject({
      status: "ready",
      key: next,
      strays: expect.arrayContaining([{ key }]),
    });
    expect(fake.objects.has(key)).toBe(true);
    expect((await dues(id)).some((at) => at > Date.now())).toBe(true);

    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ status: "deleted", key: next });
    // Only the keys whose links are still live wait, to be cleaned once more.
    for (const s of (r?.strays ?? []) as { after?: number }[]) {
      expect(s.after).toEqual(expect.any(Number));
    }
    expect(fake.objects.size).toBe(0);
    await advance(15 * 60_000);
    expect((await row(id))?.strays).toBeUndefined();
  });

  test("a previous key still owed a delete can't be taken by an app upload until it is cleaned", async () => {
    const { t, fake, objects, row, settle, advance, ready, upload, create } =
      setup({ files: minio });
    const { id, key } = await ready({}, "old");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const next = replacing(await row(id))?.key as string;
    await upload(next, "new", "image/png");
    fake.fail(
      "delete",
      5,
      new ObjectsError("PROVIDER", "InternalError", undefined, { status: 500 }),
    );
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect((await row(id))?.strays).toEqual(expect.arrayContaining([{ key }]));
    await expect(create({ key, size: 4 })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });

    // The hourly retry deletes it, and its old link has expired by then.
    await advance(60 * 60_000);
    expect((await row(id))?.strays).toBeUndefined();
    expect(fake.objects.has(key)).toBe(false);
    const taker = await create({ key, size: 4 });
    await upload(key, "mine", "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id: taker.id }));
    await settle();
    expect(text(fake.objects.get(key)?.body)).toBe("mine");
  });

  test("deleting an object mid-replace deletes both keys", async () => {
    const { t, fake, objects, row, settle, ready, upload } = setup({
      files: minio,
    });
    const { id, key } = await ready({}, "old");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const next = replacing(await row(id))?.key as string;
    await upload(next, "new", "image/png");
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted", key });
    expect(fake.objects.size).toBe(0);
    expect(script.deleted).toHaveLength(1);
  });
});

describe("replace with an app key", () => {
  test("overwrites in place: replacing, then ready with the new version", async () => {
    const { t, fake, objects, row, settle, ready, upload } = setup({
      files: minio,
    });
    const { id } = await ready(
      { key: "doc.json", contentType: "application/json" },
      "{}",
    );
    const { target } = await t.run((ctx) =>
      objects.replace(
        ctx,
        { store: "files", key: "doc.json" },
        {
          contentType: "application/json",
          size: 9,
        },
      ),
    );
    expect(await row(id)).toMatchObject({
      status: "replacing",
      key: "doc.json",
    });
    // The same key is overwritten, so the link is never conditional.
    expect(target).toMatchObject({ kind: "put" });
    expect((target as { url: string }).url).toContain(
      "fake://put/doc.json?ttl=900&",
    );
    expect(
      (target as { headers: Record<string, string> }).headers,
    ).not.toHaveProperty("if-none-match");

    await upload("doc.json", '{"a":"b"}', "application/json");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({
      status: "ready",
      key: "doc.json",
      size: 9,
      etag: fake.objects.get("doc.json")?.etag,
    });
    expect(r?.replacing).toBeUndefined();
    expect(fake.objects.has("doc.json")).toBe(true);
    expect(script.uploaded.at(-1)).toMatchObject({
      id,
      key: "doc.json",
      size: 9,
      replaced: true,
    });
  });

  test("gets no link of any kind until the new version is verified, then links resume", async () => {
    const { t, objects, settle, ready, upload } = setup({
      files: { ...minio, publicBaseUrl: "https://cdn.example.com" },
    });
    const { id } = await ready(
      { key: "doc.json", contentType: "application/json" },
      "{}",
    );
    const ref = { store: "files", key: "doc.json" };
    const links = async () => ({
      byId: await t.run((ctx) => objects.downloadUrl(ctx, id)),
      byKey: await t.run((ctx) => objects.downloadUrl(ctx, ref)),
      batch: await t.run((ctx) => objects.downloadUrls(ctx, [id, ref])),
      public: await t.run((ctx) => objects.publicUrl(ctx, id)),
      read: await t.action((ctx) => objects.read(ctx, id)),
      head: await t.action((ctx) => objects.head(ctx, id)),
    });
    const none = {
      byId: null,
      byKey: null,
      batch: [null, null],
      public: null,
      read: null,
      head: null,
    };
    expect((await links()).byId).toEqual(expect.any(String));
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "application/json", size: 9 }),
    );
    // Deny by default: from the replace on, before the PUT and after it.
    expect(await links()).toEqual(none);
    await upload("doc.json", '{"a":"b"}', "application/json");
    expect(await links()).toEqual(none);
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    expect(await links()).toEqual(none);
    await settle();
    const after = await links();
    expect(after.byId).toEqual(expect.any(String));
    expect(after.byKey).toBe(after.byId);
    expect(after.batch).toEqual([after.byId, after.byId]);
    expect(after.public).toBe("https://cdn.example.com/doc.json");
    expect(after.read?.url).toEqual(expect.any(String));
    expect(after.head).toMatchObject({ size: 9 });
  });

  test("a withheld link stays withheld when verification fails, and returns when the replace is swept back", async () => {
    const { t, objects, row, settle, until, ready, upload } = setup({
      files: { ...minio, pendingTtl: "1h" },
    });
    const failing = await ready(
      { key: "bad.json", contentType: "application/json" },
      "{}",
    );
    await t.run((ctx) =>
      objects.replace(ctx, failing.id, {
        contentType: "application/json",
        size: 6,
      }),
    );
    await upload("bad.json", "<html>", "text/html");
    await t.run((ctx) => objects.completeUpload(ctx, { id: failing.id }));
    await settle();
    expect(await row(failing.id)).toMatchObject({ status: "failed" });
    expect(
      await t.run((ctx) => objects.downloadUrl(ctx, failing.id)),
    ).toBeNull();

    const kept = await ready(
      { key: "kept.json", contentType: "application/json" },
      "{}",
    );
    await t.run((ctx) =>
      objects.replace(ctx, kept.id, {
        contentType: "application/json",
        size: 50,
      }),
    );
    expect(await t.run((ctx) => objects.downloadUrl(ctx, kept.id))).toBeNull();
    await until(Date.now() + HOUR);
    expect(await row(kept.id)).toMatchObject({ status: "ready" });
    expect(await t.run((ctx) => objects.downloadUrl(ctx, kept.id))).toEqual(
      expect.any(String),
    );
  });

  test("an app-reported replace with identical bytes still fires onUploaded and takes its expiresAt", async () => {
    const { t, objects, row, settle, ready, upload } = setup({ files: minio });
    const { id } = await ready(
      { key: "doc.json", contentType: "application/json" },
      "{}",
    );
    const expiresAt = NOW + 5 * HOUR;
    await t.run((ctx) =>
      objects.replace(ctx, id, {
        contentType: "application/json",
        size: 2,
        expiresAt,
      }),
    );
    await upload("doc.json", "{}", "application/json");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect(await row(id)).toMatchObject({ status: "ready", expiresAt });
    expect(script.uploaded.at(-1)).toMatchObject({
      id,
      replaced: true,
      completedBy: "app",
    });
  });

  test("a failed replace marks the row failed: its previous version was overwritten", async () => {
    const { t, fake, objects, row, rows, settle, advance, ready, upload } =
      setup({
        files: { ...minio, quota: { perOwner: { bytes: 100, count: 5 } } },
      });
    const { id } = await ready(
      { key: "doc.json", contentType: "application/json" },
      "{}",
    );
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "application/json", size: 6 }),
    );
    expect(await row(id)).toMatchObject({ status: "replacing" });
    await upload("doc.json", "<html>", "text/html");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/previous version was overwritten/);
    expect(fake.objects.has("doc.json")).toBe(false);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
    expect(script.uploaded).toHaveLength(1);
    const again = () =>
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "files",
          owner: "user_1",
          contentType: "application/json",
          size: 2,
          key: "doc.json",
        }),
      );
    // The failure still owes a cleanup at the key (a link to it may still
    // write): no new owner until it has run.
    await expect(again()).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    await advance(24 * HOUR);
    expect((await row(id))?.purgeAt).toEqual(expect.any(Number));
    await again();
  });

  test("a replace nobody uploaded is swept back to ready, the old version kept", async () => {
    const { t, fake, objects, row, rows, until, ready } = setup({
      files: { ...minio, pendingTtl: "1h", quota: { perOwner: { bytes: 99 } } },
    });
    const { id } = await ready(
      { key: "doc.json", contentType: "application/json" },
      "{}",
    );
    const etag = fake.objects.get("doc.json")?.etag;
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "application/json", size: 50 }),
    );
    expect(await rows("usage")).toMatchObject([{ bytes: 50 }]);
    await until(Date.now() + HOUR);
    const r = await row(id);
    expect(r).toMatchObject({
      status: "ready",
      key: "doc.json",
      size: 2,
      etag,
    });
    expect(r?.replacing).toBeUndefined();
    expect(text(fake.objects.get("doc.json")?.body)).toBe("{}");
    expect(await rows("usage")).toMatchObject([{ bytes: 2, count: 1 }]);
    expect(script.uploaded).toHaveLength(1);
  });
});

describe("replace refusals", () => {
  test("an immutable store refuses with IMMUTABLE", async () => {
    const { t, objects, ready } = setup({
      files: { ...minio, immutable: true },
    });
    const { id } = await ready();
    await expect(
      t.run((ctx) =>
        objects.replace(ctx, id, { contentType: "image/png", size: 5 }),
      ),
    ).rejects.toMatchObject({ data: { code: "IMMUTABLE" } });
  });

  test("a pending or unregistered object can't be replaced", async () => {
    const { t, objects, create } = setup({ files: minio });
    const { id } = await create();
    await expect(
      t.run((ctx) =>
        objects.replace(ctx, id, { contentType: "image/png", size: 5 }),
      ),
    ).rejects.toMatchObject({ data: { code: "NOT_READY" } });
    await expect(
      t.run((ctx) =>
        objects.replace(
          ctx,
          { store: "files", key: "none" },
          {
            contentType: "image/png",
            size: 5,
          },
        ),
      ),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
  });

  test("the new size counts against the quota, and the store's limits apply", async () => {
    const { t, objects, ready } = setup({
      files: {
        ...minio,
        maxSize: 100,
        accept: ["image/*"],
        quota: { perOwner: { bytes: 50 } },
      },
    });
    const { id } = await ready();
    const replace = (contentType: string, size: number) =>
      t.run((ctx) => objects.replace(ctx, id, { contentType, size }));
    await expect(replace("image/png", 60)).rejects.toMatchObject({
      data: { code: "QUOTA" },
    });
    await expect(replace("image/png", 101)).rejects.toMatchObject({
      data: { code: "TOO_LARGE" },
    });
    await expect(replace("text/html", 5)).rejects.toMatchObject({
      data: { code: "TYPE_REFUSED" },
    });
  });
});

describe("replace on Convex storage", () => {
  test("the new file becomes the key and the old file is deleted", async () => {
    const { t, objects, row, settle, inComponent } = setup({
      media: { provider: "convex" },
    });
    const store = (body: string) =>
      inComponent<string>((ctx) =>
        ctx.storage.store(new Blob([body], { type: "image/png" })),
      );
    const { id } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "media",
        owner: "o",
        contentType: "image/png",
        size: 3,
      }),
    );
    const old = await store("old");
    await t.run((ctx) => objects.completeUpload(ctx, { id, storageId: old }));
    await settle();

    const { target } = await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 4 }),
    );
    expect(target.kind).toBe("convex");
    const next = await store("new!");
    await t.run((ctx) => objects.completeUpload(ctx, { id, storageId: next }));
    await settle();

    expect(await row(id)).toMatchObject({
      status: "ready",
      key: next,
      size: 4,
    });
    const files = await inComponent<Row[]>((ctx) =>
      ctx.db.system.query("_storage").collect(),
    );
    expect(files.map((f) => f._id)).toEqual([next]);
    expect(script.uploaded.at(-1)).toMatchObject({ key: next, replaced: true });
  });
});

describe("a provider failure while verifying a replacement", () => {
  test("runs out of retries: the old version stays and the new key is cleaned up", async () => {
    const { t, fake, objects, row, settle, ready, upload } = setup({
      files: minio,
    });
    const { id, key } = await ready({}, "old");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const next = replacing(await row(id))?.key as string;
    await upload(next, "new", "image/png");
    fake.fail(
      "head",
      5,
      new ObjectsError("PROVIDER", "SlowDown", undefined, { status: 503 }),
    );
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready", key });
    expect(r?.failure).toMatch(/the replace failed: verification failed/);
    // The link to the new key is still live: it is cleaned once more then.
    expect(r?.strays).toEqual([{ key: next, after: expect.any(Number) }]);
    expect(fake.objects.has(next)).toBe(false);
    expect(fake.objects.has(key)).toBe(true);
  });
});

describe("replace past the multipart threshold", () => {
  test("from an action starts a multipart upload; a mutation refuses as create does", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id, key } = await ready({}, "old");
    const size = 200 * MiB;
    await expect(
      t.run((ctx) =>
        objects.replace(ctx, id, { contentType: "video/mp4", size }),
      ),
    ).rejects.toThrow(/multipart uploads start from an action/);

    const { id: same, target } = await t.action((ctx) =>
      objects.replace(ctx, id, { contentType: "video/mp4", size }),
    );
    expect(same).toBe(id);
    expect(target.kind).toBe("multipart");
    const parts = (target as { parts: { url: string }[] }).parts;
    expect(parts).toHaveLength(13);
    expect(parts[0]?.url).toContain("ttl=900");
    const open = replacing(await row(id)) as { key: string; uploadId?: string };
    expect(open.uploadId).toBe("upload-1");
    expect(await row(id)).toMatchObject({ status: "ready", key });

    const etag = await fake.uploadPart(
      {},
      open.key,
      "upload-1",
      1,
      new Blob(["mp4!"]).stream(),
      4,
    );
    await t.run((ctx) =>
      objects.completeUpload(ctx, { id, parts: [{ partNumber: 1, etag }] }),
    );
    await settle();
    expect(await row(id)).toMatchObject({
      status: "ready",
      key: open.key,
      size: 4,
      contentType: "video/mp4",
    });
    expect(fake.objects.has(key)).toBe(false);
    expect(script.uploaded.at(-1)).toMatchObject({ replaced: true });
  });

  test("a superseded multipart replacement is aborted", async () => {
    const { t, fake, objects, settle, ready } = setup({ files: minio });
    const { id } = await ready({}, "old");
    await t.action((ctx) =>
      objects.replace(ctx, id, { contentType: "video/mp4", size: 200 * MiB }),
    );
    expect(fake.uploads.size).toBe(1);
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    await settle();
    expect(fake.uploads.size).toBe(0);
  });
});

describe("Convex storage ids held by an open replacement", () => {
  test("can't be claimed by another upload (KEY_TAKEN)", async () => {
    const { t, objects, settle, inComponent } = setup({
      media: { provider: "convex" },
    });
    const store = (body: string) =>
      inComponent<string>((ctx) =>
        ctx.storage.store(new Blob([body], { type: "image/png" })),
      );
    const create = () =>
      t.run((ctx) =>
        objects.createUpload(ctx, {
          store: "media",
          owner: "o",
          contentType: "image/png",
          size: 3,
        }),
      );
    const a = await create();
    const first = await store("aaa");
    await t.run((ctx) =>
      objects.completeUpload(ctx, { id: a.id, storageId: first }),
    );
    await settle();
    const b = await create();
    await t.run((ctx) =>
      objects.replace(ctx, a.id, { contentType: "image/png", size: 3 }),
    );
    const next = await store("new");
    // Reported, not yet verified: the replacement holds the file.
    await t.run((ctx) =>
      objects.completeUpload(ctx, { id: a.id, storageId: next }),
    );
    await expect(
      t.run((ctx) =>
        objects.completeUpload(ctx, { id: b.id, storageId: next }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
  });
});

describe("superseded replacements", () => {
  test("keep their declared bytes reserved until their strays are cleaned", async () => {
    const { t, objects, rows, settle, advance, ready } = setup({
      files: { ...minio, quota: { perOwner: { bytes: 100 } } },
    });
    const { id } = await ready({}, "old");
    const replace = () =>
      t.run((ctx) =>
        objects.replace(ctx, id, { contentType: "image/png", size: 10 }),
      );
    await replace();
    await replace();
    await replace();
    await settle();
    // The open replacement holds 10; each superseded link may still upload 10.
    expect(await rows("usage")).toMatchObject([{ bytes: 30, count: 1 }]);
    await advance(15 * 60_000);
    expect(await rows("usage")).toMatchObject([{ bytes: 10, count: 1 }]);
  });

  test("are capped at 4 in flight per object, until their links expire", async () => {
    const { t, objects, settle, advance, ready } = setup({ files: minio });
    const { id } = await ready({}, "old");
    const replace = () =>
      t.run((ctx) =>
        objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
      );
    await replace();
    for (let i = 0; i < 4; i++) await replace();
    await expect(replace()).rejects.toMatchObject({
      data: {
        code: "QUOTA",
        message: expect.stringMatching(
          /too many replacements in flight; retry after the upload link expires/,
        ),
      },
    });
    await settle();
    await advance(15 * 60_000);
    await replace();
  });
});

describe("an in-place multipart replace that fails before its join", () => {
  const big = {
    ...minio,
    pendingTtl: "1h",
    quota: { perOwner: { bytes: "1 GB" } },
  };
  const open = async (h: ReturnType<typeof setup>) => {
    const { id } = await h.ready(
      { key: "doc.json", contentType: "application/json" },
      "{}",
    );
    return id;
  };
  const expectPrevious = async (h: ReturnType<typeof setup>, id: ObjectId) => {
    const r = await h.row(id);
    expect(r).toMatchObject({ status: "ready", key: "doc.json", size: 2 });
    expect(r?.replacing).toBeUndefined();
    expect(text(h.fake.objects.get("doc.json")?.body)).toBe("{}");
    expect(h.fake.uploads.size).toBe(0);
    expect(await h.rows("usage")).toMatchObject([{ bytes: 2, count: 1 }]);
    const link = await h.t.run((ctx) => h.objects.downloadUrl(ctx, id));
    expect(link).toContain("fake://get/doc.json?");
    expect(script.uploaded).toHaveLength(1);
  };

  test("abandoned: the sweep aborts it and the previous version stays ready", async () => {
    const h = setup({ files: big });
    const id = await open(h);
    await h.t.action((ctx) =>
      h.objects.replace(ctx, id, {
        contentType: "application/json",
        size: 200 * MiB,
      }),
    );
    expect(await h.row(id)).toMatchObject({ status: "replacing" });
    await h.advance(HOUR);
    await h.advance(HOUR);
    await expectPrevious(h, id);
  });

  test("createMultipart refused: the previous version stays ready", async () => {
    const h = setup({ files: big });
    const id = await open(h);
    h.fake.fail(
      "createMultipart",
      1,
      new ObjectsError("PROVIDER", "AccessDenied", undefined, { status: 403 }),
    );
    await expect(
      h.t.action((ctx) =>
        h.objects.replace(ctx, id, {
          contentType: "application/json",
          size: 200 * MiB,
        }),
      ),
    ).rejects.toThrow(/AccessDenied/);
    await h.settle();
    await expectPrevious(h, id);
  });

  test("a part list refused at the join: the previous version stays ready", async () => {
    const h = setup({ files: big });
    const id = await open(h);
    await h.t.action((ctx) =>
      h.objects.replace(ctx, id, {
        contentType: "application/json",
        size: 200 * MiB,
      }),
    );
    h.fake.fail(
      "completeMultipart",
      1,
      new ObjectsError("PROVIDER", "InvalidPart", undefined, {
        status: 400,
        providerCode: "InvalidPart",
      }),
    );
    await h.t.run((ctx) =>
      h.objects.completeUpload(ctx, {
        id,
        parts: [{ partNumber: 1, etag: '"x"' }],
      }),
    );
    await h.settle();
    await expectPrevious(h, id);
    expect((await h.row(id))?.failure).toMatch(/the replace failed/);
  });

  test("a multipart started for a superseded attempt is aborted, not attached to the next", async () => {
    const h = setup({ files: big });
    const id = await open(h);
    const createMultipart = h.fake.createMultipart.bind(h.fake);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = vi
      .spyOn(h.fake, "createMultipart")
      .mockImplementationOnce(async (...a) => {
        await gate;
        return createMultipart(...a);
      });
    slowDigest();
    const replacing = h.t.action((ctx) =>
      h.objects.replace(ctx, id, {
        contentType: "application/json",
        size: 200 * MiB,
      }),
    );
    await untilCalled(started);
    expect(started).toHaveBeenCalled();
    // Superseded (in place, same key) while the provider starts the upload.
    await h.t.run((ctx) =>
      h.objects.replace(ctx, id, { contentType: "application/json", size: 3 }),
    );
    release();
    await expect(replacing).rejects.toThrow(/no longer awaits/);
    const r = await h.row(id);
    expect(r).toMatchObject({ status: "replacing" });
    expect(r?.replacing).toMatchObject({ declaredSize: 3 });
    expect(r?.replacing).not.toHaveProperty("uploadId");
    expect(h.fake.uploads.size).toBe(0);
  });
});

describe("an in-place multipart replace whose join is unknown", () => {
  const big = {
    ...minio,
    pendingTtl: "1h",
    quota: { perOwner: { bytes: "1 GB" } },
  };
  const start = async (h: ReturnType<typeof setup>) => {
    const { id } = await h.ready(
      { key: "doc.json", contentType: "application/json" },
      "{}",
    );
    await h.t.action((ctx) =>
      h.objects.replace(ctx, id, {
        contentType: "application/json",
        size: 200 * MiB,
      }),
    );
    const etag = await h.fake.uploadPart(
      {},
      "doc.json",
      "upload-1",
      1,
      new Blob(['{"a":1}']).stream(),
      7,
    );
    return { id, parts: [{ partNumber: 1, etag }] };
  };
  const slowDown = () =>
    new ObjectsError("PROVIDER", "SlowDown", undefined, { status: 503 });

  test("joins refused with 503s until retries run out: left to the sweep, which aborts and keeps the previous version", async () => {
    const h = setup({ files: big });
    const { id, parts } = await start(h);
    h.fake.fail("completeMultipart", 5, slowDown());
    await h.t.run((ctx) => h.objects.completeUpload(ctx, { id, parts }));
    await h.settle();
    // Not reverted blindly: the join may have happened.
    const r = await h.row(id);
    expect(r).toMatchObject({ status: "replacing" });
    expect(r?.replacing).not.toHaveProperty("completedBy");
    expect(r?.replacing).toMatchObject({ uploadId: "upload-1" });

    await h.until(NOW + HOUR + 60_000);
    const done = await h.row(id);
    expect(done).toMatchObject({ status: "ready", key: "doc.json", size: 2 });
    expect(text(h.fake.objects.get("doc.json")?.body)).toBe("{}");
    expect(h.fake.uploads.size).toBe(0);
    expect(done?.strays).toBeUndefined();
    expect(await h.rows("usage")).toMatchObject([{ bytes: 2, count: 1 }]);
    expect(script.uploaded).toHaveLength(1);
  });

  test("a join that succeeded behind 503s is found by the sweep and accepted, never reverted", async () => {
    const h = setup({ files: big });
    const { id, parts } = await start(h);
    const complete = h.fake.completeMultipart.bind(h.fake);
    let joined = false;
    vi.spyOn(h.fake, "completeMultipart").mockImplementation(async (...a) => {
      if (!joined) {
        await complete(...a);
        joined = true;
      }
      throw slowDown();
    });
    await h.t.run((ctx) => h.objects.completeUpload(ctx, { id, parts }));
    await h.settle();
    expect(await h.row(id)).toMatchObject({ status: "replacing" });

    await h.until(NOW + HOUR + 60_000);
    const r = await h.row(id);
    expect(r).toMatchObject({
      status: "ready",
      key: "doc.json",
      size: 7,
      etag: h.fake.objects.get("doc.json")?.etag,
    });
    expect(text(h.fake.objects.get("doc.json")?.body)).toBe('{"a":1}');
    expect(script.uploaded.at(-1)).toMatchObject({
      replaced: true,
      completedBy: "sweep",
    });
  });

  test("a join whose abort the provider answers with success (MinIO) is still found by the sweep", async () => {
    const h = setup({ files: big });
    const { id, parts } = await start(h);
    const complete = h.fake.completeMultipart.bind(h.fake);
    let joined = false;
    vi.spyOn(h.fake, "completeMultipart").mockImplementation(async (...a) => {
      if (!joined) {
        await complete(...a);
        joined = true;
      }
      throw slowDown();
    });
    // MinIO answers 204 to aborting an upload it has completed.
    vi.spyOn(h.fake, "abortMultipart").mockResolvedValue(undefined);
    await h.t.run((ctx) => h.objects.completeUpload(ctx, { id, parts }));
    await h.settle();
    await h.until(NOW + HOUR + 60_000);
    expect(await h.row(id)).toMatchObject({
      status: "ready",
      key: "doc.json",
      size: 7,
      etag: h.fake.objects.get("doc.json")?.etag,
    });
    expect(script.uploaded.at(-1)).toMatchObject({
      replaced: true,
      completedBy: "sweep",
    });
  });

  test("a superseding replace is refused while the join is unknown", async () => {
    const h = setup({ files: big });
    const { id, parts } = await start(h);
    h.fake.fail("completeMultipart", 5, slowDown());
    await h.t.run((ctx) => h.objects.completeUpload(ctx, { id, parts }));
    await h.settle();
    expect((await h.row(id))?.replacing).toMatchObject({ joinUnknown: true });
    await expect(
      h.t.run((ctx) =>
        h.objects.replace(ctx, id, {
          contentType: "application/json",
          size: 3,
        }),
      ),
    ).rejects.toMatchObject({
      data: {
        code: "NOT_READY",
        message: expect.stringMatching(
          /previous replacement is still being checked; retry later/,
        ),
      },
    });
    expect((await h.row(id))?.replacing).toMatchObject({
      joinUnknown: true,
      uploadId: "upload-1",
    });
  });

  test("a join still unknown when sweeps have failed for a day counts as overwritten", async () => {
    const h = setup({ files: big });
    const { id, parts } = await start(h);
    h.fake.fail("completeMultipart", 5, slowDown());
    await h.t.run((ctx) => h.objects.completeUpload(ctx, { id, parts }));
    await h.settle();
    expect((await h.row(id))?.replacing).toMatchObject({ joinUnknown: true });
    // As if its sweeps had been failing since a day before this one.
    await h.inComponent(async (ctx) => {
      const r = (await ctx.db.get(id)) as Row;
      await ctx.db.patch(id, {
        replacing: {
          ...(r.replacing as object),
          pendingExpiresAt: NOW + HOUR - 24 * HOUR,
        },
      });
    });
    h.fake.fail("abortMultipart", 10_000, slowDown());
    await h.until(NOW + HOUR + 60_000);
    const r = await h.row(id);
    expect(r).toMatchObject({ status: "failed" });
    expect(r?.failure).toMatch(/previous version was overwritten/);
    expect(script.uploaded).toHaveLength(1);
  });

  test("a part signing failure whose abort also fails keeps the previous version and retries the abort", async () => {
    const h = setup({ files: big });
    const { id } = await h.ready(
      { key: "doc.json", contentType: "application/json" },
      "{}",
    );
    h.fake.fail("presignPart", 1, slowDown());
    h.fake.fail("abortMultipart", 1, slowDown());
    await expect(
      h.t.action((ctx) =>
        h.objects.replace(ctx, id, {
          contentType: "application/json",
          size: 200 * MiB,
        }),
      ),
    ).rejects.toThrow(/SlowDown/);
    const r = await h.row(id);
    expect(r).toMatchObject({ status: "ready", key: "doc.json", size: 2 });
    expect(r?.strays).toEqual([
      { key: "doc.json", uploadId: "upload-1", startedAt: expect.any(Number) },
    ]);
    await h.settle();
    expect(h.fake.uploads.size).toBe(0);
    expect((await h.row(id))?.strays).toBeUndefined();
    expect(text(h.fake.objects.get("doc.json")?.body)).toBe("{}");
    expect(await h.rows("usage")).toMatchObject([{ bytes: 2, count: 1 }]);
  });

  test("a stale attempt's multipart whose abort fails is kept as a stray and aborted later", async () => {
    const h = setup({ files: big });
    const { id } = await h.ready(
      { key: "doc.json", contentType: "application/json" },
      "{}",
    );
    const createMultipart = h.fake.createMultipart.bind(h.fake);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = vi
      .spyOn(h.fake, "createMultipart")
      .mockImplementationOnce(async (...a) => {
        await gate;
        return createMultipart(...a);
      });
    slowDigest();
    const replacing = h.t.action((ctx) =>
      h.objects.replace(ctx, id, {
        contentType: "application/json",
        size: 200 * MiB,
      }),
    );
    await untilCalled(started);
    await h.t.run((ctx) =>
      h.objects.replace(ctx, id, { contentType: "application/json", size: 3 }),
    );
    h.fake.fail("abortMultipart", 1, slowDown());
    release();
    await expect(replacing).rejects.toThrow(/no longer awaits/);
    expect((await h.row(id))?.strays).toEqual([
      { key: "doc.json", uploadId: "upload-1", startedAt: expect.any(Number) },
    ]);
    await h.settle();
    expect(h.fake.uploads.size).toBe(0);
    expect((await h.row(id))?.strays).toBeUndefined();
    expect(await h.row(id)).toMatchObject({ status: "replacing" });
  });
});

describe("the supersede cap", () => {
  test("counts superseded replacements only, not keys waiting for an old link", async () => {
    const { t, objects, row, settle, ready, upload } = setup({ files: minio });
    const { id } = await ready({}, "old");
    for (let i = 0; i < 4; i++) {
      await t.run((ctx) =>
        objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
      );
      await upload(replacing(await row(id))?.key as string, "new", "image/png");
      await t.run((ctx) => objects.completeUpload(ctx, { id }));
      await settle();
    }
    // Four previous keys wait for their links; none is a replacement in flight.
    expect((await row(id))?.strays).toHaveLength(4);
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
  });
});

describe("late PUTs through links still live when a key is deleted", () => {
  test("a fresh-key replacement refused by verification", async () => {
    const { t, fake, objects, row, settle, advance, ready, upload } = setup({
      files: minio,
    });
    const { id } = await ready({}, "old");
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "image/png", size: 3 }),
    );
    const next = replacing(await row(id))?.key as string;
    await upload(next, "<x>", "text/html");
    await t.run((ctx) => objects.completeUpload(ctx, { id }));
    await settle();
    expect(fake.objects.has(next)).toBe(false);
    await upload(next, "late", "image/png");
    await advance(15 * 60_000);
    expect(fake.objects.has(next)).toBe(false);
  });
});

describe("multipart strays and link times", () => {
  test("a fresh key's abandoned multipart whose abort meets NoSuchUpload after a join is deleted", async () => {
    const h = setup({
      files: {
        ...minio,
        keyPrefix: "u/",
        quota: { perOwner: { bytes: "1 GB" } },
      },
    });
    const { id, key } = await h.ready({}, "old");
    await h.t.action((ctx) =>
      h.objects.replace(ctx, id, { contentType: "image/png", size: 200 * MiB }),
    );
    const next = replacing(await h.row(id))?.key as string;
    expect(next).not.toBe(key);
    const etag = await h.fake.uploadPart(
      {},
      next,
      "upload-1",
      1,
      new Blob(["joined"]).stream(),
      6,
    );
    // The join happens, but every verification after it fails: the
    // replacement fails and its multipart becomes an abort-only stray.
    const complete = h.fake.completeMultipart.bind(h.fake);
    let joined = false;
    vi.spyOn(h.fake, "completeMultipart").mockImplementation(async (...a) => {
      if (!joined) {
        await complete(...a);
        joined = true;
      }
      throw new ObjectsError("PROVIDER", "SlowDown", undefined, {
        status: 503,
      });
    });
    await h.t.run((ctx) =>
      h.objects.completeUpload(ctx, {
        id,
        parts: [{ partNumber: 1, etag }],
      }),
    );
    await h.settle();
    const r = await h.row(id);
    expect(r).toMatchObject({ status: "ready", key, size: 3 });
    expect(r?.strays).toBeUndefined();
    // NoSuchUpload, and the key holds a joined object: deleted.
    expect(h.fake.objects.has(next)).toBe(false);
    expect(text(h.fake.objects.get(key)?.body)).toBe("old");
  });

  test("an in-place supersede keeps the latest link to the key on the row", async () => {
    const { t, objects, row, ready, advance } = setup({ files: minio });
    const { id } = await ready(
      { key: "doc.json", contentType: "application/json" },
      "{}",
    );
    const created = (await row(id))?.linkIssuedAt as number;
    await advance(60_000);
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "application/json", size: 3 }),
    );
    const first = (replacing(await row(id)) as { linkIssuedAt?: number })
      ?.linkIssuedAt as number;
    expect(first).toBeGreaterThan(created);
    await advance(60_000);
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "application/json", size: 4 }),
    );
    const r = await row(id);
    // The first replacement's link still writes doc.json: the row keeps it.
    expect(r?.linkIssuedAt).toBe(Math.max(created, first));
    expect(
      (replacing(r) as { linkIssuedAt?: number })?.linkIssuedAt,
    ).toBeGreaterThan(first);
  });
});

describe("a replace and the object's expiry", () => {
  /** Replaces `id` with `body` (a component key) and lets it verify. */
  async function replaceWith(
    h: ReturnType<typeof setup>,
    id: ObjectId,
    body: string,
    expiresAt?: number,
  ) {
    await h.t.run((ctx) =>
      h.objects.replace(ctx, id, {
        contentType: "image/png",
        size: body.length,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      }),
    );
    await h.upload(
      replacing(await h.row(id))?.key as string,
      body,
      "image/png",
    );
    await h.t.run((ctx) => h.objects.completeUpload(ctx, { id }));
    await h.settle();
  }

  test("without expiresAt keeps the old expiry and fires it at the old time", async () => {
    const h = setup({
      scratch: { ...minio, keyPrefix: "tmp/", expireAfter: "2h" },
    });
    const { id } = await h.ready({ store: "scratch" }, "old");
    const expiresAt = (await h.row(id))?.expiresAt as number;
    // The store's expireAfter, from when the first upload became ready.
    expect(expiresAt).toBeCloseTo(NOW + 2 * HOUR, -2);
    await h.advance(HOUR);
    await replaceWith(h, id, "new!");
    expect(await h.row(id)).toMatchObject({
      status: "ready",
      size: 4,
      expiresAt,
    });
    expect(await h.dues(id)).toContain(expiresAt);
    await h.until(expiresAt);
    expect(await h.row(id)).toMatchObject({ status: "deleted" });
  });

  test("without expiresAt leaves an object with no expiry without one, expireAfter notwithstanding", async () => {
    const h = setup({
      scratch: { ...minio, keyPrefix: "tmp/", expireAfter: "2h" },
    });
    const { id } = await h.ready({ store: "scratch" }, "old");
    // As an object registered without an expiry (say, adopted).
    await h.inComponent((ctx) => ctx.db.patch(id, { expiresAt: undefined }));
    await replaceWith(h, id, "new!");
    expect((await h.row(id))?.expiresAt).toBeUndefined();
    await h.advance(3 * HOUR);
    expect(await h.row(id)).toMatchObject({ status: "ready" });
  });

  test("with expiresAt moves the expiry", async () => {
    const h = setup({
      scratch: { ...minio, keyPrefix: "tmp/", expireAfter: "2h" },
    });
    const { id } = await h.ready({ store: "scratch" }, "old");
    const later = NOW + 5 * HOUR;
    await replaceWith(h, id, "new!", later);
    expect(await h.row(id)).toMatchObject({
      status: "ready",
      expiresAt: later,
    });
    await h.until(NOW + 2 * HOUR);
    expect(await h.row(id)).toMatchObject({ status: "ready" });
    await h.until(later);
    expect(await h.row(id)).toMatchObject({ status: "deleted" });
  });
});
