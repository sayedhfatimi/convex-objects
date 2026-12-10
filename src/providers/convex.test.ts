/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { internal } from "../component/_generated/api.js";
import schema from "../component/schema.js";
import { ObjectsError } from "../shared/types.js";
import { convexAdapter } from "./convex.js";
import type { AdapterContext } from "./types.js";

const modules = import.meta.glob("../component/**/*.ts");

async function capabilityOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return (e as { data?: { code: string; capability?: string } }).data
      ?.capability;
  }
  return undefined;
}

function setup() {
  const t = convexTest(schema, modules);
  const seen: { url: string; init: RequestInit }[] = [];
  const uploaded: { id: string; text: string }[] = [];
  const body = new TextEncoder().encode("0123456789".repeat(20));
  const stub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init: init ?? {} });
    if (init?.method === "POST") {
      // The upload URL: drain the stream into storage, answer { storageId }.
      expect(init.body).toBeInstanceOf(ReadableStream);
      // (No nested t.run here: the caller already holds convex-test's lock.)
      const text = await new Response(init.body as ReadableStream).text();
      const storageId = `uploaded-${uploaded.length}`;
      uploaded.push({ id: storageId, text });
      return Response.json({ storageId });
    }
    const range = new Headers(init?.headers).get("range");
    const m = range?.match(/^bytes=(\d+)-(\d+)$/);
    return m
      ? new Response(body.slice(Number(m[1]), Number(m[2]) + 1), {
          status: 206,
        })
      : new Response(body);
  });
  const withCtx = <T>(fn: (ctx: AdapterContext) => Promise<T>) =>
    t.run((c) =>
      fn({
        storage: c.storage,
        fetch: stub as typeof fetch,
        storageMeta: async () => null,
      }),
    );
  return { t, seen, uploaded, stub, body, withCtx };
}

test("head reports size and type from the system table", async () => {
  const { t } = setup();
  const id = await t.run((c) =>
    c.storage.store(new Blob(["hello"], { type: "text/plain" })),
  );
  const storageMeta = (storageId: string) =>
    t.query(internal.storage.storageMeta, { storageId });
  const meta = await convexAdapter.head({ storageMeta }, id);
  expect(meta).toMatchObject({ size: 5, contentType: "text/plain" });
  expect(meta?.etag).toMatch(/\S/);
  expect(await convexAdapter.head({ storageMeta }, "not-an-id")).toBeNull();
});

test("presignGet returns the serving URL; requireExpiry throws CAPABILITY expiringLinks", async () => {
  const { t, withCtx } = setup();
  const id = await t.run((c) => c.storage.store(new Blob(["x"])));
  const url = await withCtx((ctx) =>
    convexAdapter.presignGet(ctx, id, { ttl: 60, signedAt: 0 }),
  );
  expect(url).toMatch(/^https?:\/\//);
  const cap = await capabilityOf(
    withCtx((ctx) =>
      convexAdapter.presignGet(ctx, id, {
        ttl: 60,
        signedAt: 0,
        requireExpiry: true,
      }),
    ),
  );
  expect(cap).toBe("expiringLinks");
});

test("list throws CAPABILITY list; presignPut and multipart refuse too", async () => {
  const { withCtx } = setup();
  expect(
    await capabilityOf(
      withCtx((ctx) => convexAdapter.list(ctx, "", { limit: 10 })),
    ),
  ).toBe("list");
  expect(
    await capabilityOf(
      withCtx((ctx) =>
        convexAdapter.presignPut(ctx, "k", { ttl: 60, signedAt: 0 }),
      ),
    ),
  ).toBe("appKeys");
  expect(
    await capabilityOf(
      withCtx((ctx) => convexAdapter.createMultipart(ctx, "k", {})),
    ),
  ).toBe("multipart");
});

test("put streams three chunks to a fresh upload URL and returns the storage id", async () => {
  const { seen, uploaded, withCtx } = setup();
  const chunks = ["aaaa", "bbbb", "cccc"].map((s) =>
    new TextEncoder().encode(s),
  );
  const stream = new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
  const { etag } = await withCtx((ctx) =>
    convexAdapter.put(ctx, "ignored", stream, {
      contentType: "audio/mpeg",
      contentLength: 12,
    }),
  );
  const post = seen.find((s) => s.init.method === "POST");
  const headers = new Headers(post?.init.headers);
  expect(headers.get("content-length")).toBe("12");
  expect(headers.get("content-type")).toBe("audio/mpeg");
  expect((post?.init as { duplex?: string } | undefined)?.duplex).toBe("half");
  expect(uploaded).toEqual([{ id: etag, text: "aaaabbbbcccc" }]);
});

test("put refuses stored headers (CAPABILITY storedHeaders)", async () => {
  const { withCtx } = setup();
  expect(
    await capabilityOf(
      withCtx((ctx) =>
        convexAdapter.put(ctx, "k", "x", {
          contentLength: 1,
          cacheControl: "max-age=1",
        }),
      ),
    ),
  ).toBe("storedHeaders");
});

test("get with a range sends Range: bytes=0-99 and returns 206", async () => {
  const { t, seen, withCtx } = setup();
  const id = await t.run((c) => c.storage.store(new Blob(["x"])));
  const { status, bytes } = await withCtx(async (ctx) => {
    const res = await convexAdapter.get(ctx, id, { range: [0, 99] });
    return { status: res.status, bytes: (await res.arrayBuffer()).byteLength };
  });
  expect(status).toBe(206);
  expect(bytes).toBe(100);
  expect(new Headers(seen[0]?.init.headers).get("range")).toBe("bytes=0-99");
});

test("get with a range refuses a whole-file answer (200) instead of returning it as the range", async () => {
  const { t, withCtx, stub } = setup();
  const id = await t.run((c) => c.storage.store(new Blob(["x"])));
  // A serving endpoint that ignores Range.
  stub.mockImplementationOnce(async () => new Response("0123456789"));
  await withCtx(async (ctx) => {
    const read = convexAdapter.get(ctx, id, { range: [0, 3] });
    await expect(read).rejects.toBeInstanceOf(ObjectsError);
    await expect(read).rejects.toMatchObject({
      data: { code: "PROVIDER", status: 200 },
      message: expect.stringMatching(/range/),
    });
    return null;
  });
});

test("delete removes the file", async () => {
  const { t, withCtx } = setup();
  const id = await t.run((c) => c.storage.store(new Blob(["x"])));
  await withCtx((ctx) => convexAdapter.delete(ctx, id));
  expect(await t.run((c) => c.storage.getUrl(id as never))).toBeNull();
});
