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

/** Replaces the global `fetch` the URL transfers use; returns its calls. */
function fakeFetch(respond: (url: string, init: RequestInit) => Response) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) =>
      respond(String(input), init ?? {}),
    );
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
      stores({
        quota: { perOwner: { bytes: 100 } },
        // Past 24.8 days a fake timer fires at once: keep it shorter.
        tombstoneRetention: "1d",
      });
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
    expect(left).toMatchObject([{ store: "files", key, status: "deleted" }]);
    // The id is the same, so links by id now point at the new store.
    expect(await t.run((ctx) => objects.downloadUrl(ctx, id))).toContain(
      `fake://get/o/moved/`,
    );
    expect(
      await t.run((ctx) => objects.getByKey(ctx, "files", key)),
    ).toMatchObject({ status: "deleted" });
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
    expect(await t.run((ctx) => objects.jobStatus(ctx, jobId))).toMatchObject({
      kind: "move",
      status: "done",
      progress: { objects: 1, bytes: 5, failed: 0 },
    });
    // The upload link signed for the old key may still write it: the key
    // is cleaned once more when that link expires.
    await upload(key, "late", "image/png");
    await advance(15 * 60_000);
    expect(fake.objects.has(key)).toBe(false);
    // The old row is purged after the store's tombstone retention.
    await advance(2 * 24 * 3_600_000);
    expect((await rows("objects")).map((r) => r._id)).toEqual([id]);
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
    expect(await t.run((ctx) => objects.jobStatus(ctx, jobId))).toMatchObject({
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
    expect(await t.run((ctx) => objects.jobStatus(ctx, jobId))).toMatchObject({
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
});

describe("URL transfers", () => {
  test("copyToUrl streams to a fake URL and never calls arrayBuffer on the source", async () => {
    const { t, fake, objects, ready, settle } = stores();
    const { id } = await ready({}, "hello");
    // The source's body may only be streamed.
    const get = fake.get.bind(fake);
    fake.get = async (ctx, key, o) => {
      const res = await get(ctx, key, o);
      const refuse = () => {
        throw new Error("the source body was buffered");
      };
      Object.assign(res, { arrayBuffer: refuse, blob: refuse, text: refuse });
      return res;
    };
    const received: { url: string; headers: unknown; body: string }[] = [];
    const fetchFn = fakeFetch((url, init) => {
      received.push({ url, headers: init.headers, body: "" });
      const at = received.length - 1;
      void new Response(init.body as ReadableStream).text().then((b) => {
        (received[at] as { body: string }).body = b;
      });
      return new Response(null, { status: 200 });
    });
    const url =
      "https://backup.example/obj?X-Amz-Credential=CONSOLEKEY%2F20261209&X-Amz-Signature=abc123def456";
    const jobId = await t.run((ctx) =>
      objects.copyToUrl(ctx, id, {
        url,
        headers: { "content-type": "image/png" },
      }),
    );
    await settle();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const init = fetchFn.mock.calls[0]?.[1] as RequestInit & {
      duplex?: string;
    };
    expect(init.method).toBe("PUT");
    expect(init.duplex).toBe("half");
    expect(init.body).toBeInstanceOf(ReadableStream);
    expect(received[0]).toMatchObject({
      url,
      headers: { "content-type": "image/png", "content-length": "5" },
      body: "hello",
    });
    expect(await t.run((ctx) => objects.jobStatus(ctx, jobId))).toMatchObject({
      kind: "copyToUrl",
      status: "done",
      progress: { objects: 1, bytes: 5, failed: 0 },
    });
  });

  test("a failing URL fails the job without the URL in the error or the job row", async () => {
    const { t, objects, ready, rows, settle } = stores();
    const { id } = await ready({}, "hello");
    fakeFetch(() => new Response("denied", { status: 403 }));
    const url = "https://backup.example/obj?X-Amz-Signature=sekret123456";
    const jobId = await t.run((ctx) => objects.copyToUrl(ctx, id, { url }));
    await settle();
    const status = await t.run((ctx) => objects.jobStatus(ctx, jobId));
    expect(status).toMatchObject({
      status: "failed",
      error: "the URL answered HTTP 403 on PUT",
    });
    const [job] = await rows("jobs");
    expect(JSON.stringify(job)).not.toContain("sekret123456");
  });

  test("restoreFromUrl keeps the id and refills the bytes", async () => {
    const { t, fake, objects, ready, row, settle } = stores();
    const { id, key } = await ready({}, "hello");
    // Lost from the bucket, say in a new deployment.
    fake.objects.delete(key);
    fakeFetch(
      () =>
        new Response("hello", {
          headers: { "content-length": "5", "content-type": "image/png" },
        }),
    );
    const jobId = await t.run((ctx) =>
      objects.restoreFromUrl(ctx, id, { url: "https://backup.example/obj" }),
    );
    await settle();
    expect(text(fake.objects.get(key)?.body)).toBe("hello");
    expect(await row(id)).toMatchObject({
      status: "ready",
      key,
      size: 5,
      etag: fake.objects.get(key)?.etag,
    });
    expect(await t.run((ctx) => objects.jobStatus(ctx, jobId))).toMatchObject({
      kind: "restore",
      status: "done",
      progress: { objects: 1, bytes: 5 },
    });
  });

  test("a URL with no content-length fails the item", async () => {
    const { t, objects, row, rows, settle } = stores();
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("hello"));
        c.close();
      },
    });
    fakeFetch(() => new Response(body));
    const { jobId, id } = await t.run((ctx) =>
      objects.createFromUrl(ctx, {
        store: "other",
        owner: "user_1",
        url: "https://source.example/a.png",
        contentType: "image/png",
      }),
    );
    await settle();
    expect(await rows("jobItems")).toMatchObject([
      { status: "failed", error: "source has no length" },
    ]);
    expect(await t.run((ctx) => objects.jobStatus(ctx, jobId))).toMatchObject({
      status: "failed",
      error: "source has no length",
      progress: { objects: 0, failed: 1 },
    });
    expect(await row(id)).toMatchObject({
      status: "failed",
      failure: "source has no length",
    });
  });

  test("createFromUrl registers a pending row and fills it", async () => {
    const { t, far, objects, row, rows, settle } = stores();
    fakeFetch(
      () =>
        new Response("hello", {
          headers: { "content-length": "5", "content-type": "image/png" },
        }),
    );
    const { jobId, id } = await t.run((ctx) =>
      objects.createFromUrl(ctx, {
        store: "other",
        owner: "user_1",
        url: "https://source.example/a.png",
        contentType: "image/png",
      }),
    );
    expect(await row(id)).toMatchObject({ status: "pending", origin: "url" });
    await settle();
    expect(await row(id)).toMatchObject({
      status: "ready",
      origin: "url",
      key: `o/${id}`,
      size: 5,
    });
    expect(text(far.objects.get(`o/${id}`)?.body)).toBe("hello");
    expect(await rows("usage")).toMatchObject([{ bytes: 5, count: 1 }]);
    expect(script.uploaded).toMatchObject([{ id, replaced: false }]);
    expect(await t.run((ctx) => objects.jobStatus(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 1, bytes: 5 },
    });
  });

  test("createFromUrl over the quota fails before a byte is written", async () => {
    const { t, far, objects, row, settle } = stores();
    const put = vi.spyOn(far, "put");
    fakeFetch(
      () =>
        new Response("x".repeat(200), {
          headers: { "content-length": "200" },
        }),
    );
    const { id } = await t.run((ctx) =>
      objects.createFromUrl(ctx, {
        store: "other",
        owner: "user_1",
        url: "https://source.example/big",
        contentType: "image/png",
      }),
    );
    await settle();
    expect(put).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({
      status: "failed",
      failure: expect.stringMatching(/quota/),
    });
  });
});
