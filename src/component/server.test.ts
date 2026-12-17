/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  resetScript,
  script,
  TEST_CREDENTIALS,
} from "../../test/app/script.js";
import { minio, NOW, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  resetAdapters();
});

const text = (bytes: Uint8Array | undefined) =>
  bytes === undefined ? undefined : new TextDecoder().decode(bytes);

describe("server.put", () => {
  test("put to a new key registers ready", async () => {
    const { t, fake, objects, row, rows, settle } = setup({
      files: {
        ...minio,
        keyPrefix: "ctl/",
        quota: { perOwner: { bytes: 100 } },
        cacheControl: "no-cache",
      },
    });
    const id = await t.action((ctx) =>
      objects.put(ctx, {
        store: "files",
        owner: "user_1",
        key: "ctl/state.json",
        body: '{"day":1}',
        contentType: "application/json",
        metadata: { kind: "control" },
      }),
    );
    expect(await row(id)).toMatchObject({
      status: "ready",
      key: "ctl/state.json",
      origin: "put",
      size: 9,
      contentType: "application/json",
      metadata: { kind: "control" },
      etag: fake.objects.get("ctl/state.json")?.etag,
    });
    expect(text(fake.objects.get("ctl/state.json")?.body)).toBe('{"day":1}');
    // The store's cacheControl goes on every server-side write.
    expect(fake.objects.get("ctl/state.json")?.cacheControl).toBe("no-cache");
    expect(await rows("usage")).toMatchObject([{ bytes: 9, count: 1 }]);
    await settle();
    expect(script.uploaded).toMatchObject([
      { id, key: "ctl/state.json", size: 9, replaced: false },
    ]);
  });

  test("put without a key gets a component key; an ArrayBuffer body works", async () => {
    const { t, fake, objects, row } = setup({
      files: { ...minio, keyPrefix: "u/" },
    });
    const id = await t.action((ctx) =>
      objects.put(ctx, {
        store: "files",
        owner: "user_1",
        body: new TextEncoder().encode("bytes").buffer as ArrayBuffer,
        contentType: "application/octet-stream",
      }),
    );
    expect(await row(id)).toMatchObject({
      status: "ready",
      key: `u/${id}`,
      componentKey: true,
      size: 5,
    });
    expect(text(fake.objects.get(`u/${id}`)?.body)).toBe("bytes");
  });

  test("put to a registered key replaces it and fires onUploaded with replaced: true", async () => {
    const { t, fake, objects, row, settle } = setup({ files: minio });
    const put = (body: string) =>
      t.action((ctx) =>
        objects.put(ctx, {
          store: "files",
          owner: "user_1",
          key: "state.json",
          body,
          contentType: "application/json",
        }),
      );
    const id = await put("{}");
    const putFn = vi.spyOn(fake, "put");
    const again = await put('{"v":2}');
    expect(again).toBe(id);
    // A server-side write never signs a condition: it is a plain PUT.
    expect(putFn).toHaveBeenCalledTimes(1);
    expect(await row(id)).toMatchObject({
      status: "ready",
      key: "state.json",
      size: 7,
    });
    expect((await row(id))?.linkIssuedAt).toBeUndefined();
    expect(text(fake.objects.get("state.json")?.body)).toBe('{"v":2}');
    await settle();
    expect(script.uploaded).toMatchObject([
      { id, replaced: false },
      { id, key: "state.json", size: 7, replaced: true },
    ]);
  });

  test("put to a registered key on an immutable store throws IMMUTABLE", async () => {
    const { t, fake, objects } = setup({
      files: { ...minio, immutable: true },
    });
    const put = (body: string) =>
      t.action((ctx) =>
        objects.put(ctx, {
          store: "files",
          owner: "user_1",
          key: "a.txt",
          body,
          contentType: "text/plain",
        }),
      );
    await put("one");
    await expect(put("two")).rejects.toMatchObject({
      data: { code: "IMMUTABLE" },
    });
    expect(text(fake.objects.get("a.txt")?.body)).toBe("one");
  });

  test("put to the key of a component-keyed object throws KEY_TAKEN and leaves it alone", async () => {
    const { t, fake, objects, row } = setup({
      files: { ...minio, keyPrefix: "u/" },
    });
    const id = await t.action((ctx) =>
      objects.put(ctx, {
        store: "files",
        owner: "user_1",
        body: "one",
        contentType: "text/plain",
      }),
    );
    const key = `u/${id}`;
    await expect(
      t.action((ctx) =>
        objects.put(ctx, {
          store: "files",
          owner: "user_1",
          key,
          body: "two",
          contentType: "text/plain",
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_TAKEN" } });
    expect(await row(id)).toMatchObject({ status: "ready", key });
    expect((await row(id))?.replacing).toBeUndefined();
    expect(text(fake.objects.get(key)?.body)).toBe("one");
  });

  test("a body over 5 MiB is refused before anything is registered", async () => {
    const { t, objects, rows } = setup({ files: minio });
    await expect(
      t.action((ctx) =>
        objects.put(ctx, {
          store: "files",
          owner: "user_1",
          body: "x".repeat(5 * 1024 * 1024 + 1),
          contentType: "text/plain",
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "TOO_LARGE" } });
    expect(await rows("objects")).toEqual([]);
  });

  test("a failed write fails the row and releases its quota", async () => {
    const { t, fake, objects, rows } = setup({
      files: { ...minio, quota: { perOwner: { bytes: 100 } } },
    });
    const { ObjectsError } = await import("../shared/types.js");
    fake.fail(
      "put",
      1,
      new ObjectsError("PROVIDER", "InternalError (HTTP 500)", undefined, {
        status: 500,
      }),
    );
    await expect(
      t.action((ctx) =>
        objects.put(ctx, {
          store: "files",
          owner: "user_1",
          key: "a.txt",
          body: "abc",
          contentType: "text/plain",
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "PROVIDER" } });
    expect(await rows("objects")).toMatchObject([
      { status: "failed", failure: expect.stringMatching(/the put failed/) },
    ]);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
  });

  test("a failed overwriting put leaves the previous version ready, and housekeeping keeps it", async () => {
    const { t, fake, objects, row, rows, advance } = setup({
      files: { ...minio, quota: { perOwner: { bytes: 100 } } },
    });
    const { ObjectsError } = await import("../shared/types.js");
    const put = (body: string) =>
      t.action((ctx) =>
        objects.put(ctx, {
          store: "files",
          owner: "user_1",
          key: "state.json",
          body,
          contentType: "application/json",
        }),
      );
    const id = await put("{}");
    const etag = fake.objects.get("state.json")?.etag;
    fake.fail(
      "put",
      1,
      new ObjectsError("PROVIDER", "InternalError (HTTP 500)", undefined, {
        status: 500,
      }),
    );
    await expect(put('{"v":2}')).rejects.toMatchObject({
      data: { code: "PROVIDER" },
    });
    expect(await row(id)).toMatchObject({
      status: "ready",
      key: "state.json",
      size: 2,
      etag,
      failure: expect.stringMatching(/the replace failed/),
    });
    expect((await row(id))?.replacing).toBeUndefined();
    expect(await rows("usage")).toMatchObject([{ bytes: 2, count: 1 }]);
    // Past the replacement's pendingTtl: nothing deletes the intact key.
    await advance(48 * 3_600_000);
    expect(await row(id)).toMatchObject({ status: "ready", etag });
    expect(text(fake.objects.get("state.json")?.body)).toBe("{}");
  });

  test("an overwriting put that fails in place frees its key once its cleanup has run", async () => {
    const { t, fake, objects, row, settle, create } = setup({ files: minio });
    const put = (body: string) =>
      t.action((ctx) =>
        objects.put(ctx, {
          store: "files",
          owner: "user_1",
          key: "state.json",
          body,
          contentType: "application/json",
        }),
      );
    const id = await put("{}");
    // The store keeps fewer bytes than were written: refused after the
    // previous version was overwritten.
    const head = fake.head.bind(fake);
    fake.head = async (ctx, key) => {
      const meta = await head(ctx, key);
      return meta === null ? null : { ...meta, size: meta.size - 1 };
    };
    await expect(put('{"v":2}')).rejects.toThrow(/stored, 7 written/);
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({
      status: "failed",
      failure: expect.stringMatching(/previous version was overwritten/),
    });
    expect(r?.purgeAt).toEqual(expect.any(Number));
    expect(fake.objects.has("state.json")).toBe(false);
    // No upload link was ever signed for the key: it is free at once.
    const again = await create({
      key: "state.json",
      contentType: "application/json",
    });
    expect(await row(again.id)).toMatchObject({ status: "pending" });
  });

  test("an overwriting put whose credentials fail never touched the key: the previous version stays ready", async () => {
    const { t, fake, objects, row } = setup({ files: minio });
    const put = (body: string) =>
      t.action((ctx) =>
        objects.put(ctx, {
          store: "files",
          owner: "user_1",
          key: "state.json",
          body,
          contentType: "application/json",
        }),
      );
    const id = await put("{}");
    const etag = fake.objects.get("state.json")?.etag;
    const head = vi.spyOn(fake, "head");
    script.respond = (call) => {
      if (call.purpose === "write") throw new Error("no credentials today");
      return TEST_CREDENTIALS;
    };
    await expect(put('{"v":2}')).rejects.toThrow("credentials callback failed");
    // Nothing was sent, so nothing needed checking.
    expect(head).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ status: "ready", size: 2, etag });
  });
});

describe("server.put and a HEAD that can't be measured", () => {
  const unmeasuredReply = async () => {
    const { ObjectsError } = await import("../shared/types.js");
    return new ObjectsError(
      "PROVIDER",
      "HEAD can't measure the object: no content-length",
      undefined,
      { providerCode: "UnmeasuredReply" },
    );
  };
  const putJson = (s: ReturnType<typeof setup>) =>
    s.t.action((ctx) =>
      s.objects.put(ctx, {
        store: "files",
        owner: "user_1",
        key: "state.json",
        body: '{"day":1}',
        contentType: "application/json",
      }),
    );

  test("is asked once more", async () => {
    const s = setup({ files: minio });
    s.fake.fail("head", 1, await unmeasuredReply());
    const head = vi.spyOn(s.fake, "head");
    const id = await putJson(s);
    expect(head).toHaveBeenCalledTimes(2);
    expect(await s.row(id)).toMatchObject({
      status: "ready",
      size: 9,
      etag: s.fake.objects.get("state.json")?.etag,
    });
  });

  test("twice, the put's own strong etag and the bytes written are registered", async () => {
    const s = setup({ files: minio });
    s.fake.fail("head", 2, await unmeasuredReply());
    const head = vi.spyOn(s.fake, "head");
    const put = s.fake.put.bind(s.fake);
    vi.spyOn(s.fake, "put").mockImplementationOnce(async (...a) => {
      await put(...a);
      return { etag: '"from-the-write"' };
    });
    const id = await putJson(s);
    expect(head).toHaveBeenCalledTimes(2);
    expect(await s.row(id)).toMatchObject({
      status: "ready",
      size: 9,
      contentType: "application/json",
      etag: '"from-the-write"',
    });
  });

  test("after an overwriting put that landed, the object fails as overwritten, never ready on its old version", async () => {
    const s = setup({ files: minio });
    const first = await putJson(s);
    s.fake.fail("head", 100, await unmeasuredReply());
    const put = s.fake.put.bind(s.fake);
    vi.spyOn(s.fake, "put").mockImplementationOnce(async (...a) => {
      await put(...a);
      return { etag: 'W/"weak"' };
    });
    await expect(putJson(s)).rejects.toMatchObject({
      data: { providerCode: "UnmeasuredReply" },
    });
    expect(await s.row(first)).toMatchObject({
      status: "failed",
      failure: expect.stringMatching(/previous version was overwritten/),
    });
  });

  test("after an overwriting put that failed before it returned, two unmeasured HEADs keep the previous version", async () => {
    const s = setup({ files: minio });
    const id = await putJson(s);
    const etag = s.fake.objects.get("state.json")?.etag;
    const { ObjectsError } = await import("../shared/types.js");
    s.fake.fail(
      "put",
      1,
      new ObjectsError("PROVIDER", "InternalError (HTTP 500)", undefined, {
        status: 500,
      }),
    );
    s.fake.fail("head", 2, await unmeasuredReply());
    const head = vi.spyOn(s.fake, "head");
    await expect(putJson(s)).rejects.toMatchObject({
      data: { code: "PROVIDER" },
    });
    // Both unmeasured replies went to stillHolds: the write never returned.
    expect(head).toHaveBeenCalledTimes(2);
    expect(await s.row(id)).toMatchObject({
      status: "ready",
      etag,
      failure: expect.stringMatching(/the replace failed/),
    });
    expect(s.fake.objects.has("state.json")).toBe(true);
  });

  test("a row registered with a weak etag is kept when a failed put leaves its bytes: etags compare without W/", async () => {
    const s = setup({ files: minio });
    const id = await putJson(s);
    const etag = s.fake.objects.get("state.json")?.etag as string;
    // As 0.3.2 registered it from a compressed HEAD.
    await s.inComponent((ctx) =>
      ctx.db.patch(id, { etag: `W/${etag}`, size: 0 }),
    );
    const { ObjectsError } = await import("../shared/types.js");
    s.fake.fail(
      "put",
      1,
      new ObjectsError("PROVIDER", "InternalError (HTTP 500)", undefined, {
        status: 500,
      }),
    );
    await expect(putJson(s)).rejects.toMatchObject({
      data: { code: "PROVIDER" },
    });
    expect(await s.row(id)).toMatchObject({ status: "ready" });
    expect(s.fake.objects.has("state.json")).toBe(true);
  });

  test("twice after a put whose etag is weak, the put fails", async () => {
    const s = setup({ files: minio });
    s.fake.fail("head", 2, await unmeasuredReply());
    const put = s.fake.put.bind(s.fake);
    vi.spyOn(s.fake, "put").mockImplementationOnce(async (...a) => {
      await put(...a);
      return { etag: 'W/"weak"' };
    });
    await expect(putJson(s)).rejects.toMatchObject({
      data: { code: "PROVIDER", providerCode: "UnmeasuredReply" },
    });
    expect(await s.rows("objects")).toMatchObject([{ status: "failed" }]);
  });
});

describe("the content type bound", () => {
  test("a declared content type over 255 characters is refused everywhere one is taken", async () => {
    const { t, objects, ready } = setup({ files: minio });
    // Its essence is fine: only the length refuses it.
    const long = `image/png; x=${"a".repeat(243)}`;
    expect(long).toHaveLength(256);
    const refused = { data: { code: "TYPE_REFUSED" } };
    const input = { store: "files", owner: "o", contentType: long, size: 5 };
    await expect(
      t.run((ctx) => objects.createUpload(ctx, input)),
    ).rejects.toMatchObject(refused);
    // From an action past the threshold: startMultipart.
    await expect(
      t.action((ctx) =>
        objects.createUpload(ctx, { ...input, size: 64 * 1024 * 1024 }),
      ),
    ).rejects.toMatchObject(refused);
    await expect(
      t.action((ctx) =>
        objects.uploadLinks(ctx, {
          store: "files",
          owner: "o",
          items: [{ key: "b.png", contentType: long, size: 5 }],
        }),
      ),
    ).rejects.toMatchObject(refused);
    await expect(
      t.action((ctx) =>
        objects.put(ctx, {
          store: "files",
          owner: "o",
          key: "a.png",
          body: "hello",
          contentType: long,
        }),
      ),
    ).rejects.toMatchObject(refused);
    const { id } = await ready();
    await expect(
      t.run((ctx) => objects.replace(ctx, id, { contentType: long, size: 5 })),
    ).rejects.toMatchObject(refused);
    await expect(
      t.run((ctx) => objects.updateMetadata(ctx, id, { contentType: long })),
    ).rejects.toMatchObject(refused);
    await expect(
      t.action((ctx) =>
        objects.createFromUrl(ctx, {
          store: "files",
          owner: "o",
          contentType: long,
          url: "https://source.example/a.png",
        }),
      ),
    ).rejects.toMatchObject(refused);
    // 255 is still fine.
    await expect(
      t.run((ctx) =>
        objects.createUpload(ctx, {
          ...input,
          contentType: long.slice(0, 255),
        }),
      ),
    ).resolves.toMatchObject({ target: { kind: "put" } });
  });
});

describe("server.read, head and list", () => {
  test("read returns a fresh short-lived link for a ready object, null otherwise", async () => {
    const { t, objects, ready, create } = setup({ files: minio });
    const { id } = await ready({}, "hello");
    const link = await t.action((ctx) =>
      objects.read(ctx, id, { range: [0, 1] }),
    );
    expect(link?.url).toContain(
      `fake://get/${id}?ttl=300&signedAt=${Date.now()}`,
    );
    expect(link?.headers).toEqual({ range: "bytes=0-1" });
    const pending = await create();
    expect(await t.action((ctx) => objects.read(ctx, pending.id))).toBeNull();
    expect(
      await t.action((ctx) =>
        objects.read(ctx, { store: "files", key: "nope" }),
      ),
    ).toBeNull();
  });

  test("head asks the provider about a registered object", async () => {
    const { t, fake, objects, ready } = setup({ files: minio });
    const { id, key } = await ready({}, "hello");
    const meta = await t.action((ctx) => objects.head(ctx, id));
    expect(meta).toMatchObject({ size: 5, contentType: "image/png" });
    fake.objects.delete(key);
    expect(await t.action((ctx) => objects.head(ctx, id))).toBeNull();
  });

  test("listProvider lists the bucket under a prefix, paged", async () => {
    const { t, upload, objects } = setup({
      files: { ...minio, keyPrefix: "p/" },
    });
    for (const k of ["p/a", "p/b", "p/c", "q/x"]) await upload(k, "1");
    const first = await t.action((ctx) =>
      objects.listProvider(ctx, { store: "files", prefix: "p/", limit: 2 }),
    );
    expect(first.items.map((i) => i.key)).toEqual(["p/a", "p/b"]);
    const second = await t.action((ctx) =>
      objects.listProvider(ctx, {
        store: "files",
        prefix: "p/",
        limit: 2,
        ...(first.cursor === undefined ? {} : { cursor: first.cursor }),
      }),
    );
    expect(second.items.map((i) => i.key)).toEqual(["p/c"]);
    await expect(
      t.action((ctx) =>
        objects.listProvider(ctx, { store: "files", prefix: "q/" }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_INVALID" } });
    await expect(
      t.action((ctx) =>
        objects.listProvider(ctx, { store: "files", prefix: "p/\uD800" }),
      ),
    ).rejects.toMatchObject({
      data: {
        code: "KEY_INVALID",
        message: "invalid prefix: not well-formed Unicode (a lone surrogate)",
      },
    });
  });
});
