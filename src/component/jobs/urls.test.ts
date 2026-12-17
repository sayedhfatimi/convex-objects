/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  resetScript,
  script,
  TEST_CREDENTIALS,
} from "../../../test/app/script.js";
import { minio, NOW, setup } from "../../../test/harness.js";
import { convexAdapter } from "../../providers/convex.js";
import { createFakeAdapter } from "../../providers/fake.js";
import { registerAdapter, resetAdapters } from "../../providers/registry.js";
import type { ObjectAdapter } from "../../providers/types.js";
import { ObjectsError } from "../../shared/types.js";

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

/** Replaces the global `fetch` URL transfers use (store adapters here are fakes). */
function fakeFetch(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) =>
      respond(String(input), init ?? {}),
    );
}

const body = (s: string, headers: Record<string, string> = {}) =>
  new Response(s, {
    headers: { "content-length": String(s.length), ...headers },
  });

describe("copyToUrl", () => {
  test("copyToUrl streams to a fake URL and never calls arrayBuffer on the source", async () => {
    const { t, fake, objects, ready, rows } = stores();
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
    const fetchFn = fakeFetch(async (url, init) => {
      received.push({
        url,
        headers: init.headers,
        body: await new Response(init.body as ReadableStream).text(),
      });
      return new Response(null, { status: 200 });
    });
    const url =
      "https://backup.example/obj?X-Amz-Credential=CONSOLEKEY%2F20261209&X-Amz-Signature=abc123def456";
    const jobId = await t.action((ctx) =>
      objects.copyToUrl(ctx, id, {
        url,
        headers: { "content-type": "image/png" },
      }),
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const init = fetchFn.mock.calls[0]?.[1] as RequestInit & {
      duplex?: string;
    };
    expect(init).toMatchObject({
      method: "PUT",
      duplex: "half",
      redirect: "manual",
    });
    expect(init.body).toBeInstanceOf(ReadableStream);
    expect(received[0]).toMatchObject({
      url,
      headers: { "content-type": "image/png", "content-length": "5" },
      body: "hello",
    });
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      kind: "copyToUrl",
      status: "done",
      progress: { objects: 1, bytes: 5, failed: 0 },
    });
    // No URL or header in any job row, nor in the pool's work.
    const [job] = await rows("jobs");
    expect(JSON.stringify(job)).not.toContain("backup.example");
    expect(JSON.stringify(await rows("jobItems"))).not.toContain(
      "backup.example",
    );
  });

  test("a failing URL throws and fails the job, with no URL in the error", async () => {
    const { t, objects, ready, rows } = stores();
    const { id } = await ready({}, "hello");
    fakeFetch(() => new Response("denied", { status: 403 }));
    const url = "https://backup.example/obj?X-Amz-Signature=sekret123456";
    await expect(
      t.action((ctx) => objects.copyToUrl(ctx, id, { url })),
    ).rejects.toThrow("the URL answered HTTP 403 on PUT");
    const [job] = await rows("jobs");
    expect(job).toMatchObject({
      status: "failed",
      error: "the URL answered HTTP 403 on PUT",
    });
    expect(JSON.stringify(await rows("jobs"))).not.toContain("sekret123456");
  });

  test("an upload link that redirects fails, and nothing is sent again", async () => {
    const { t, fake, objects, ready, rows } = stores();
    const { id } = await ready({}, "hello");
    const gets = vi.spyOn(fake, "get");
    const fetchFn = fakeFetch(
      () =>
        new Response(null, {
          status: 307,
          headers: { location: "https://b.example/obj" },
        }),
    );
    await expect(
      t.action((ctx) =>
        objects.copyToUrl(ctx, id, { url: "https://a.example/obj" }),
      ),
    ).rejects.toThrow(
      "the destination redirected; upload links must not redirect",
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(gets).toHaveBeenCalledTimes(1);
    expect(await rows("jobs")).toMatchObject([{ status: "failed" }]);
  });
});

describe("the URL guard on app-passed URLs", () => {
  test("http, private addresses and redirects to them are refused", async () => {
    const { t, objects, ready, rows } = stores();
    const { id } = await ready({}, "hello");
    const fetchFn = fakeFetch(() => body("hello"));
    await expect(
      t.action((ctx) =>
        objects.copyToUrl(ctx, id, { url: "http://backup.example/o?sig=1" }),
      ),
    ).rejects.toMatchObject({
      data: { code: "URL_REFUSED", message: expect.stringMatching(/https/) },
    });
    await expect(
      t.action((ctx) =>
        objects.restoreFromUrl(ctx, id, { url: "https://10.0.0.1/backup" }),
      ),
    ).rejects.toMatchObject({ data: { code: "URL_REFUSED" } });
    await expect(
      t.action((ctx) =>
        objects.createFromUrl(ctx, {
          store: "files",
          owner: "user_1",
          url: "https://169.254.169.254/latest/meta-data",
          contentType: "image/png",
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "URL_REFUSED" } });
    expect(fetchFn).not.toHaveBeenCalled();
    // Refused before anything was registered or started.
    expect((await rows("objects")).map((r) => r._id)).toEqual([id]);
    expect(await rows("jobs")).toEqual([]);
    expect(await rows("objects")).toMatchObject([{ status: "ready" }]);

    fetchFn.mockImplementation(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://192.168.0.10/x" },
        }),
    );
    await expect(
      t.action((ctx) =>
        objects.restoreFromUrl(ctx, id, { url: "https://cdn.example/x" }),
      ),
    ).rejects.toMatchObject({
      data: { code: "URL_REFUSED", message: expect.stringMatching(/private/) },
    });
  });

  test("a GET redirect is followed with no app headers on any hop", async () => {
    const { t, objects } = stores();
    const fetchFn = fakeFetch((url) =>
      url === "https://a.example/a.png"
        ? new Response(null, {
            status: 302,
            headers: { location: "https://cdn.example/a.png" },
          })
        : body("hello"),
    );
    await t.action((ctx) =>
      objects.createFromUrl(ctx, {
        store: "other",
        owner: "user_1",
        url: "https://a.example/a.png",
        contentType: "image/png",
      }),
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchFn.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.has("authorization")).toBe(false);
      expect([...headers.keys()]).toEqual([]);
    }
  });

  test("a redirected hop that fails leaves neither its token nor its path in any error", async () => {
    const { t, objects, rows } = stores();
    const hop = "https://cdn.example/secret/path?token=tok123";
    fakeFetch((url) => {
      if (url === hop) throw new TypeError(`fetch failed: ${hop}`);
      return new Response(null, { status: 302, headers: { location: hop } });
    });
    const error = await t
      .action((ctx) =>
        objects.createFromUrl(ctx, {
          store: "other",
          owner: "user_1",
          url: "https://a.example/a.png?sig=first",
          contentType: "image/png",
        }),
      )
      .catch((e: Error) => e);
    const stored = JSON.stringify([
      await rows("jobs"),
      await rows("jobItems"),
      await rows("objects"),
    ]);
    for (const text of [String((error as Error).message), stored]) {
      for (const leak of ["tok123", "/secret/path", "sig=first"]) {
        expect(text).not.toContain(leak);
      }
    }
    expect(String((error as Error).message)).toContain("https://cdn.example");
  });

  test("a redirected body that errors leaves no trace of the final hop's URL", async () => {
    const { t, objects, rows } = stores();
    const hop = "https://cdn.example/final/obj?X-Amz-Signature=finalsig12345";
    fakeFetch((url) => {
      if (url !== hop) {
        return new Response(null, { status: 302, headers: { location: hop } });
      }
      const broken = new ReadableStream({
        pull(c) {
          c.error(new Error(`connection reset reading ${hop}`));
        },
      });
      return new Response(broken, { headers: { "content-length": "5" } });
    });
    const error = await t
      .action((ctx) =>
        objects.createFromUrl(ctx, {
          store: "other",
          owner: "user_1",
          url: "https://a.example/a.png",
          contentType: "image/png",
        }),
      )
      .catch((e: Error) => e);
    const stored = JSON.stringify([
      await rows("jobs"),
      await rows("jobItems"),
      await rows("objects"),
    ]);
    expect(String((error as Error).message)).toContain("connection reset");
    for (const text of [String((error as Error).message), stored]) {
      for (const leak of ["finalsig12345", "cdn.example/final"]) {
        expect(text).not.toContain(leak);
      }
    }
  });

  test("allowPrivateNetwork opts out per call", async () => {
    const { t, fake, objects, ready } = stores();
    const { id, key } = await ready({}, "hello");
    fakeFetch(() => body("HELLO", { "content-type": "image/png" }));
    await t.action((ctx) =>
      objects.restoreFromUrl(ctx, id, {
        url: "http://10.0.0.5:9000/backup/a",
        allowPrivateNetwork: true,
      }),
    );
    expect(text(fake.objects.get(key)?.body)).toBe("HELLO");
  });

  test("a Convex destination's own upload URL (http, private) needs no opt-out", async () => {
    const h = setup({ media: { provider: "convex" } });
    const uploadUrl = "http://10.0.0.5:3210/api/storage/upload?token=t";
    // The real Convex adapter, handed a self-hosted backend's upload URL.
    const adapter: ObjectAdapter = {
      ...convexAdapter,
      put: (ctx, key, b, o) =>
        convexAdapter.put(
          {
            ...ctx,
            storage: Object.assign(Object.create(ctx.storage ?? null), {
              generateUploadUrl: async () => uploadUrl,
            }),
          },
          key,
          b,
          o,
        ),
      head: async () => ({
        size: 5,
        etag: "sha",
        contentType: "image/png",
        lastModified: Date.now(),
      }),
    };
    registerAdapter("convex", adapter);
    const posted: string[] = [];
    fakeFetch(async (url, init) => {
      if (url === uploadUrl) {
        posted.push(await new Response(init.body as ReadableStream).text());
        return Response.json({ storageId: "kg_pinned" });
      }
      return body("hello");
    });
    const { id } = await h.t.action((ctx) =>
      h.objects.createFromUrl(ctx, {
        store: "media",
        owner: "user_1",
        url: "https://source.example/a.png",
        contentType: "image/png",
      }),
    );
    expect(posted).toEqual(["hello"]);
    expect(await h.row(id)).toMatchObject({
      status: "ready",
      key: "kg_pinned",
    });
  });
});

describe("restoreFromUrl", () => {
  test("restoreFromUrl keeps the id and refills the bytes", async () => {
    const { t, fake, objects, ready, row, rows } = stores({
      quota: { perOwner: { bytes: 100 } },
    });
    const { id, key } = await ready({}, "hello");
    // Lost from the bucket, say in a new deployment.
    fake.objects.delete(key);
    fakeFetch(() => body("hello!", { "content-type": "image/png" }));
    const jobId = await t.action((ctx) =>
      objects.restoreFromUrl(ctx, id, { url: "https://backup.example/obj" }),
    );
    expect(text(fake.objects.get(key)?.body)).toBe("hello!");
    const r = await row(id);
    expect(r).toMatchObject({
      status: "ready",
      key,
      size: 6,
      etag: fake.objects.get(key)?.etag,
    });
    expect(r?.replacing).toBeUndefined();
    expect(await rows("usage")).toMatchObject([{ bytes: 6, count: 1 }]);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      kind: "restore",
      status: "done",
      progress: { objects: 1, bytes: 6 },
    });
    // The object is the same object: no hook ran for the restore.
    expect(script.uploaded).toHaveLength(1);
  });

  test("a content type change completed after the restore began refuses it before a byte is written", async () => {
    const { t, fake, objects, ready, row, rows, inComponent } = stores();
    const { id, key } = await ready({ contentType: "image/png" }, "hello");
    const put = vi.spyOn(fake, "put");
    fakeFetch(async () => {
      // While the URL is read, a type change runs to the end: the row has
      // the new type, no marker, the same etag.
      await inComponent((ctx) =>
        ctx.db.patch(id, { contentType: "image/webp" }),
      );
      return body("hello!", { "content-type": "image/png" });
    });
    await expect(
      t.action((ctx) =>
        objects.restoreFromUrl(ctx, id, { url: "https://backup.example/obj" }),
      ),
    ).rejects.toMatchObject({
      data: {
        code: "NOT_READY",
        message: "the object changed while it was restored",
      },
    });
    expect(put).not.toHaveBeenCalled();
    expect(text(fake.objects.get(key)?.body)).toBe("hello");
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready", contentType: "image/webp" });
    expect(r?.replacing).toBeUndefined();
    expect(await rows("jobItems")).toMatchObject([{ status: "failed" }]);
  });

  test("a restore over the quota is refused before a byte is written", async () => {
    const { t, fake, objects, ready, row, rows } = stores({
      quota: { perOwner: { bytes: 8 } },
    });
    const { id, key } = await ready({}, "hello");
    const put = vi.spyOn(fake, "put");
    fakeFetch(() => body("0123456789"));
    await expect(
      t.action((ctx) =>
        objects.restoreFromUrl(ctx, id, { url: "https://backup.example/obj" }),
      ),
    ).rejects.toMatchObject({ data: { code: "QUOTA" } });
    expect(put).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ status: "ready", key, size: 5 });
    expect((await row(id))?.replacing).toBeUndefined();
    expect(await rows("usage")).toMatchObject([{ bytes: 5, count: 1 }]);
    expect(await rows("jobItems")).toMatchObject([{ status: "failed" }]);
  });

  test("a restore in place that fails verification leaves the object failed, its previous version overwritten", async () => {
    const { t, fake, objects, ready, row, rows } = stores({
      quota: { perOwner: { bytes: 100 } },
    });
    const { id } = await ready({}, "hello");
    // The store keeps fewer bytes than were sent.
    const head = fake.head.bind(fake);
    fake.head = async (ctx, key) => {
      const meta = await head(ctx, key);
      return meta === null ? null : { ...meta, size: meta.size - 1 };
    };
    fakeFetch(() => body("HELLO"));
    await expect(
      t.action((ctx) =>
        objects.restoreFromUrl(ctx, id, { url: "https://backup.example/obj" }),
      ),
    ).rejects.toThrow(/4 bytes arrived, 5 expected/);
    const r = await row(id);
    expect(r).toMatchObject({
      status: "failed",
      failure: expect.stringMatching(/previous version was overwritten/),
    });
    expect(r?.replacing).toBeUndefined();
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
  });
});

describe("a restore that failed in place", () => {
  test("frees its key once the object's last upload link has expired", async () => {
    const MIN = 60_000;
    const UPLOAD_TTL = 15 * MIN;
    const { t, fake, objects, ready, row, settle, until, create } = stores();
    // Its upload link was signed at NOW.
    const { id, key } = await ready({ key: "a/r.png" }, "hello");
    const head = fake.head.bind(fake);
    fake.head = async (ctx, k) => {
      const meta = await head(ctx, k);
      return meta === null ? null : { ...meta, size: meta.size - 1 };
    };
    fakeFetch(() => body("HELLO"));
    await expect(
      t.action((ctx) =>
        objects.restoreFromUrl(ctx, id, { url: "https://backup.example/obj" }),
      ),
    ).rejects.toThrow(/4 bytes arrived, 5 expected/);
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({
      status: "failed",
      failure: expect.stringMatching(/previous version was overwritten/),
    });
    expect(r?.purgeAt).toEqual(expect.any(Number));
    await expect(create({ key })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    await until(NOW + UPLOAD_TTL - MIN);
    await expect(create({ key })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
    await until(NOW + UPLOAD_TTL);
    const again = await create({ key });
    expect(await row(again.id)).toMatchObject({ status: "pending" });
  });
});

describe("a restore whose written key can't be measured", () => {
  test("fails as overwritten: its write landed, so the previous version is gone", async () => {
    const { t, fake, objects, ready, row } = stores();
    const { id } = await ready({ key: "a/r.png" }, "hello");
    fake.fail(
      "head",
      100,
      new ObjectsError(
        "PROVIDER",
        "HEAD can't measure the object: no content-length",
        undefined,
        { providerCode: "UnmeasuredReply" },
      ),
    );
    fakeFetch(() => body("HELLO"));
    await expect(
      t.action((ctx) =>
        objects.restoreFromUrl(ctx, id, { url: "https://backup.example/obj" }),
      ),
    ).rejects.toMatchObject({ data: { providerCode: "UnmeasuredReply" } });
    expect(await row(id)).toMatchObject({
      status: "failed",
      failure: expect.stringMatching(/previous version was overwritten/),
    });
  });
});

describe("a restore whose write failed before it returned", () => {
  const failingPut = () =>
    new ObjectsError("PROVIDER", "InternalError (HTTP 500)", undefined, {
      status: 500,
    });

  test("two unmeasured HEADs keep the previous version", async () => {
    const { t, fake, objects, ready, row } = stores();
    const { id, key } = await ready({ key: "a/r.png" }, "hello");
    const etag = fake.objects.get(key)?.etag;
    fake.fail("put", 1, failingPut());
    fake.fail(
      "head",
      2,
      new ObjectsError(
        "PROVIDER",
        "HEAD can't measure the object: no content-length",
        undefined,
        { providerCode: "UnmeasuredReply" },
      ),
    );
    fakeFetch(() => body("HELLO"));
    const head = vi.spyOn(fake, "head");
    await expect(
      t.action((ctx) =>
        objects.restoreFromUrl(ctx, id, { url: "https://backup.example/obj" }),
      ),
    ).rejects.toMatchObject({ data: { code: "PROVIDER" } });
    // Both unmeasured replies went to stillHolds: the write never returned.
    expect(head).toHaveBeenCalledTimes(2);
    expect(await row(id)).toMatchObject({ status: "ready", etag });
    expect(fake.objects.has(key)).toBe(true);
  });

  test("a row registered with a weak etag is kept: etags compare without W/", async () => {
    const { t, fake, objects, ready, row, inComponent } = stores();
    const { id, key } = await ready({ key: "a/r.png" }, "hello");
    const etag = fake.objects.get(key)?.etag as string;
    await inComponent((ctx) => ctx.db.patch(id, { etag: `W/${etag}` }));
    fake.fail("put", 1, failingPut());
    fakeFetch(() => body("HELLO"));
    await expect(
      t.action((ctx) =>
        objects.restoreFromUrl(ctx, id, { url: "https://backup.example/obj" }),
      ),
    ).rejects.toMatchObject({ data: { code: "PROVIDER" } });
    expect(await row(id)).toMatchObject({ status: "ready" });
    expect(fake.objects.has(key)).toBe(true);
  });
});

describe("restore failures", () => {
  test.each([
    ["before", false],
    ["after", true],
  ])(
    "an object deleted during its restore stays deleted, the late bytes cleaned (its cleanup ran %s the write)",
    async (_when, cleanedFirst) => {
      const { t, fake, objects, ready, row, rows, settle } = stores({
        quota: { perOwner: { bytes: 100 } },
      });
      // A second object of the owner's keeps the counter above zero, so a
      // double release would show (the counter clamps at zero).
      await ready({}, "other");
      const { id, key } = await ready({}, "hello");
      // The restore's write waits until the object has been deleted.
      let reached!: () => void;
      const atPut = new Promise<void>((r) => {
        reached = r;
      });
      let resume!: () => void;
      const deleted = new Promise<void>((r) => {
        resume = r;
      });
      const put = fake.put.bind(fake);
      fake.put = async (ctx, k, b, o) => {
        reached();
        await deleted;
        return put(ctx, k, b, o);
      };
      fakeFetch(() => body("HELLO!"));
      const restoring = t
        .action((ctx) =>
          objects.restoreFromUrl(ctx, id, {
            url: "https://backup.example/obj",
          }),
        )
        .catch((e: Error) => e);
      await atPut;
      await t.run((ctx) => objects.delete(ctx, id));
      if (cleanedFirst) await settle();
      resume();
      expect(String(await restoring)).toContain(
        "the object was deleted during the restore",
      );
      fake.put = put;
      await settle();
      const r = await row(id);
      expect(r).toMatchObject({ status: "deleted" });
      expect(r?.replacing).toBeUndefined();
      expect(fake.objects.has(key)).toBe(false);
      expect(await rows("usage")).toMatchObject([{ bytes: 5, count: 1 }]);
      expect(await rows("jobItems")).toMatchObject([
        {
          status: "failed",
          error: "the object was deleted during the restore",
        },
      ]);
    },
  );

  test("a restore that fails before its PUT leaves the previous version ready", async () => {
    const { t, fake, objects, ready, row, rows } = stores({
      quota: { perOwner: { bytes: 100 } },
    });
    const { id, key } = await ready({}, "hello");
    const etag = fake.objects.get(key)?.etag;
    const put = vi.spyOn(fake, "put");
    // Credentials for the write fail, after the restore was opened.
    script.respond = (call) => {
      if (call.purpose === "write") throw new Error("vault down");
      return TEST_CREDENTIALS;
    };
    fakeFetch(() => body("HELLO!"));
    await expect(
      t.action((ctx) =>
        objects.restoreFromUrl(ctx, id, { url: "https://backup.example/obj" }),
      ),
    ).rejects.toMatchObject({ data: { code: "CREDENTIALS" } });
    expect(put).not.toHaveBeenCalled();
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready", key, size: 5, etag });
    expect(r?.replacing).toBeUndefined();
    expect(r?.failure).toMatch(/the replace failed/);
    expect(await rows("usage")).toMatchObject([{ bytes: 5, count: 1 }]);
  });

  test("a failed PUT whose HEAD still shows the old etag leaves the previous version ready", async () => {
    const { t, fake, objects, ready, row, rows } = stores({
      quota: { perOwner: { bytes: 100 } },
    });
    const { id, key } = await ready({}, "hello");
    const etag = fake.objects.get(key)?.etag;
    fake.fail(
      "put",
      1,
      new ObjectsError("PROVIDER", "InternalError (HTTP 500)", undefined, {
        status: 500,
      }),
    );
    fakeFetch(() => body("HELLO!"));
    await expect(
      t.action((ctx) =>
        objects.restoreFromUrl(ctx, id, { url: "https://backup.example/obj" }),
      ),
    ).rejects.toMatchObject({ data: { code: "PROVIDER" } });
    expect(await row(id)).toMatchObject({ status: "ready", size: 5, etag });
    expect(await rows("usage")).toMatchObject([{ bytes: 5, count: 1 }]);
  });
});

describe("createFromUrl", () => {
  test("a URL with no content-length fails the item", async () => {
    const { t, objects, rows } = stores();
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("hello"));
        c.close();
      },
    });
    fakeFetch(() => new Response(stream));
    await expect(
      t.action((ctx) =>
        objects.createFromUrl(ctx, {
          store: "other",
          owner: "user_1",
          url: "https://source.example/a.png",
          contentType: "image/png",
        }),
      ),
    ).rejects.toThrow("source has no length");
    expect(await rows("jobItems")).toMatchObject([
      { status: "failed", error: "source has no length" },
    ]);
    expect(await rows("jobs")).toMatchObject([
      {
        status: "failed",
        error: "source has no length",
        progress: { objects: 0, failed: 1 },
      },
    ]);
    expect((await rows("objects")).map((r) => [r.status, r.failure])).toEqual([
      ["failed", "source has no length"],
    ]);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
  });

  test("createFromUrl registers a pending row and fills it", async () => {
    const { t, far, objects, row, rows, settle } = stores();
    fakeFetch(() => body("hello", { "content-type": "image/png" }));
    const { jobId, id } = await t.action((ctx) =>
      objects.createFromUrl(ctx, {
        store: "other",
        owner: "user_1",
        url: "https://source.example/a.png",
        contentType: "image/png",
      }),
    );
    expect(await row(id)).toMatchObject({
      status: "ready",
      origin: "url",
      key: `o/${id}`,
      size: 5,
    });
    expect(text(far.objects.get(`o/${id}`)?.body)).toBe("hello");
    expect(await rows("usage")).toMatchObject([{ bytes: 5, count: 1 }]);
    await settle();
    expect(script.uploaded).toMatchObject([{ id, replaced: false }]);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 1, bytes: 5 },
    });
  });

  test("createFromUrl over the quota fails before a byte is written", async () => {
    const { t, far, objects, rows } = stores();
    const put = vi.spyOn(far, "put");
    fakeFetch(() => body("x".repeat(200)));
    await expect(
      t.action((ctx) =>
        objects.createFromUrl(ctx, {
          store: "other",
          owner: "user_1",
          url: "https://source.example/big",
          contentType: "image/png",
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "QUOTA" } });
    expect(put).not.toHaveBeenCalled();
    expect(await rows("objects")).toMatchObject([
      { status: "failed", failure: expect.stringMatching(/quota/) },
    ]);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
  });

  test("an inline transfer that never reports back is failed after the deadline", async () => {
    const { t, objects, rows, advance } = stores();
    // The action hangs on the URL and never reports (it would be killed
    // at the end of its run time).
    fakeFetch(() => new Promise<Response>(() => undefined));
    void t.action((ctx) =>
      objects.createFromUrl(ctx, {
        store: "other",
        owner: "user_1",
        url: "https://source.example/a.png",
        contentType: "image/png",
      }),
    );
    await vi.waitFor(async () => {
      expect(await rows("jobItems")).toHaveLength(1);
    });
    expect(await rows("jobItems")).toMatchObject([{ status: "running" }]);
    await advance(20 * 60_000);
    expect(await rows("jobItems")).toMatchObject([
      { status: "failed", error: expect.stringMatching(/run time/) },
    ]);
    expect(await rows("objects")).toMatchObject([{ status: "failed" }]);
    expect(await rows("usage")).toMatchObject([{ bytes: 0, count: 0 }]);
  });
});
