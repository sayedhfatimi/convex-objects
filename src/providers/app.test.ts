/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import { appStorage } from "../../test/harness.js";
import { ObjectsError } from "../shared/types.js";
import { appAdapter } from "./app.js";
import { adapterFor } from "./registry.js";
import type { AdapterContext } from "./types.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");

async function capabilityOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return (e as { data?: { code: string; capability?: string } }).data
      ?.capability;
  }
  return undefined;
}

const NAMES = [
  "uploadUrl",
  "fileUrls",
  "fileMeta",
  "filePage",
  "deleteFiles",
] as const;

function setup() {
  const t = convexTest(appSchema, appModules);
  const seen: { url: string; init: RequestInit }[] = [];
  const uploaded: { id: string; text: string }[] = [];
  const body = new TextEncoder().encode("0123456789".repeat(20));
  const stub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init: init ?? {} });
    if (init?.method === "POST") {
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
  // Handles are the function names here; the runners call the mounted functions.
  const handles = Object.fromEntries(NAMES.map((n) => [n, n])) as Record<
    (typeof NAMES)[number],
    string
  >;
  const withCtx = <T>(
    fn: (ctx: AdapterContext) => Promise<T>,
    o: { mutations?: boolean } = {},
  ) =>
    t.run((c) =>
      fn({
        fetch: stub as typeof fetch,
        app: {
          handles,
          runQuery: (h, args) =>
            c.runQuery(
              appStorage[h as (typeof NAMES)[number]] as never,
              args as never,
            ),
          ...(o.mutations === false
            ? {}
            : {
                runMutation: (h: string, args: Record<string, unknown>) =>
                  c.runMutation(
                    appStorage[h as (typeof NAMES)[number]] as never,
                    args as never,
                  ),
              }),
        },
      }),
    );
  const store = (text: string, type?: string) =>
    t.run((c) =>
      c.storage.store(new Blob([text], type === undefined ? {} : { type })),
    );
  return { t, seen, uploaded, stub, body, withCtx, store };
}

describe("the app adapter", () => {
  test("is the adapter for app stores and lists in creation order", () => {
    expect(adapterFor({ provider: "app", keyPrefix: "" } as never)).toBe(
      appAdapter,
    );
    expect(appAdapter.listOrder).toBe("creation");
    expect(appAdapter.capabilities).toMatchObject({
      list: true,
      batchDelete: true,
      appKeys: false,
    });
  });

  test("uploadUrl asks the app's mutation; without runMutation it is a plain Error", async () => {
    const { withCtx } = setup();
    const url = await withCtx((ctx) => appAdapter.uploadUrl?.(ctx) as never);
    expect(url).toMatch(/^https?:\/\//);
    const err = await withCtx((ctx) => appAdapter.uploadUrl?.(ctx) as never, {
      mutations: false,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ObjectsError);
  });

  test("head reports size, type, sha256 as the etag and creation time; null for a missing file", async () => {
    const { withCtx, store } = setup();
    const id = await store("hello", "text/plain");
    const [meta, none] = await withCtx(async (ctx) => [
      await appAdapter.head(ctx, id),
      await appAdapter.head(ctx, "not-an-id"),
    ]);
    expect(meta).toMatchObject({ size: 5, contentType: "text/plain" });
    expect(meta?.etag).toMatch(/\S/);
    expect(meta?.lastModified).toBeGreaterThan(0);
    expect(none).toBeNull();
  });

  test("headMany answers in the keys' order, null for each missing", async () => {
    const { withCtx, store } = setup();
    const a = await store("a");
    const b = await store("bb");
    const metas = await withCtx((ctx) =>
      (appAdapter.headMany as NonNullable<typeof appAdapter.headMany>)(ctx, [
        b,
        "not-an-id",
        a,
      ]),
    );
    expect(metas.map((m) => m?.size ?? null)).toEqual([2, null, 1]);
  });

  test("presignGet returns the serving URL, NOT_FOUND for a missing file, CAPABILITY expiringLinks on requireExpiry", async () => {
    const { withCtx, store } = setup();
    const id = await store("x");
    const url = await withCtx((ctx) =>
      appAdapter.presignGet(ctx, id, { ttl: 60, signedAt: 0 }),
    );
    expect(url).toMatch(/^https?:\/\//);
    const missing = withCtx((ctx) =>
      appAdapter.presignGet(ctx, "not-an-id", { ttl: 60, signedAt: 0 }),
    );
    await expect(missing).rejects.toMatchObject({
      data: { code: "NOT_FOUND" },
    });
    expect(
      await capabilityOf(
        withCtx((ctx) =>
          appAdapter.presignGet(ctx, id, {
            ttl: 60,
            signedAt: 0,
            requireExpiry: true,
          }),
        ),
      ),
    ).toBe("expiringLinks");
  });

  test("get with a range sends Range: bytes=0-99 and returns 206", async () => {
    const { seen, withCtx, store } = setup();
    const id = await store("x");
    const { status, bytes } = await withCtx(async (ctx) => {
      const res = await appAdapter.get(ctx, id, { range: [0, 99] });
      return {
        status: res.status,
        bytes: (await res.arrayBuffer()).byteLength,
      };
    });
    expect(status).toBe(206);
    expect(bytes).toBe(100);
    expect(new Headers(seen[0]?.init.headers).get("range")).toBe("bytes=0-99");
  });

  test("get with a range refuses a whole-file answer (200)", async () => {
    const { withCtx, stub, store } = setup();
    const id = await store("x");
    stub.mockImplementationOnce(async () => new Response("0123456789"));
    await withCtx(async (ctx) => {
      const read = appAdapter.get(ctx, id, { range: [0, 3] });
      await expect(read).rejects.toMatchObject({
        data: { code: "PROVIDER", status: 200 },
        message: expect.stringMatching(/range/),
      });
      return null;
    });
  });

  test("get of a missing file is NOT_FOUND", async () => {
    const { withCtx } = setup();
    await withCtx(async (ctx) => {
      await expect(appAdapter.get(ctx, "not-an-id")).rejects.toMatchObject({
        data: { code: "NOT_FOUND" },
      });
      return null;
    });
  });

  test("put streams three chunks to a fresh upload URL and returns the storage id", async () => {
    const { seen, uploaded, withCtx } = setup();
    const stream = new ReadableStream({
      start(c) {
        for (const s of ["aaaa", "bbbb", "cccc"]) {
          c.enqueue(new TextEncoder().encode(s));
        }
        c.close();
      },
    });
    const { etag } = await withCtx((ctx) =>
      appAdapter.put(ctx, "ignored", stream, {
        contentType: "audio/mpeg",
        contentLength: 12,
      }),
    );
    const post = seen.find((s) => s.init.method === "POST");
    const headers = new Headers(post?.init.headers);
    expect(post?.url).toMatch(/^https?:\/\//);
    expect(headers.get("content-length")).toBe("12");
    expect(headers.get("content-type")).toBe("audio/mpeg");
    expect(uploaded).toEqual([{ id: etag, text: "aaaabbbbcccc" }]);
  });

  test("put refuses stored headers (CAPABILITY storedHeaders)", async () => {
    const { withCtx } = setup();
    expect(
      await capabilityOf(
        withCtx((ctx) =>
          appAdapter.put(ctx, "k", "x", {
            contentLength: 1,
            cacheControl: "max-age=1",
          }),
        ),
      ),
    ).toBe("storedHeaders");
  });

  test("list pages through the files in creation order with type and sha256, and refuses a prefix", async () => {
    const { withCtx, store } = setup();
    const ids = [
      await store("a", "text/plain"),
      await store("bb"),
      await store("ccc"),
    ];
    const { first, second } = await withCtx(async (ctx) => {
      const first = await appAdapter.list(ctx, "", { limit: 2 });
      const second = await appAdapter.list(ctx, "", {
        limit: 2,
        ...(first.cursor === undefined ? {} : { cursor: first.cursor }),
      });
      return { first, second };
    });
    expect(first.items.map((i) => i.key)).toEqual(ids.slice(0, 2));
    expect(first.cursor).toBeDefined();
    expect(second.items.map((i) => i.key)).toEqual(ids.slice(2));
    expect(second.cursor).toBeUndefined();
    expect(first.items[0]).toMatchObject({
      size: 1,
      contentType: "text/plain",
    });
    expect(first.items[0]?.etag).toMatch(/\S/);
    expect(first.items[1]).not.toHaveProperty("contentType");
    await withCtx(async (ctx) => {
      await expect(
        appAdapter.list(ctx, "u/", { limit: 2 }),
      ).rejects.toMatchObject({ data: { code: "KEY_INVALID" } });
      return null;
    });
  });

  test("delete removes the file; a missing one is not an error", async () => {
    const { t, withCtx, store } = setup();
    const id = await store("x");
    await withCtx((ctx) => appAdapter.delete(ctx, id));
    expect(await t.run((c) => c.storage.getUrl(id as never))).toBeNull();
    await withCtx((ctx) => appAdapter.delete(ctx, id));
  });

  test("deleteMany removes in chunks of 100 and reports nothing failed", async () => {
    const { t, withCtx, store } = setup();
    const ids: string[] = [];
    for (let i = 0; i < 230; i++) ids.push(await store(`f${i}`));
    const calls: number[] = [];
    const result = await withCtx(async (ctx) => {
      const app = ctx.app as NonNullable<AdapterContext["app"]>;
      const run = app.runMutation as NonNullable<typeof app.runMutation>;
      return appAdapter.deleteMany(
        {
          ...ctx,
          app: {
            ...app,
            runMutation: (h, args) => {
              calls.push((args.ids as string[]).length);
              return run(h, args);
            },
          },
        },
        ids,
      );
    });
    expect(result).toEqual({ failed: [] });
    expect(calls).toEqual([100, 100, 30]);
    expect(
      await t.run((c) => c.db.system.query("_storage").collect()),
    ).toHaveLength(0);
  });

  test("each other operation throws its CAPABILITY", async () => {
    const { withCtx } = setup();
    const cap = (f: (ctx: AdapterContext) => Promise<unknown>) =>
      capabilityOf(withCtx(f));
    expect(
      await cap((c) => appAdapter.presignPut(c, "k", { ttl: 1, signedAt: 0 })),
    ).toBe("appKeys");
    expect(
      await cap((c) =>
        appAdapter.presignPart(c, "k", "u", 1, { ttl: 1, signedAt: 0 }),
      ),
    ).toBe("multipart");
    expect(await cap((c) => appAdapter.createMultipart(c, "k", {}))).toBe(
      "multipart",
    );
    expect(await cap((c) => appAdapter.copy(c, "a", "b"))).toBe(
      "serverSideCopy",
    );
    expect(
      await cap((c) => appAdapter.uploadPartCopy(c, "k", "u", 1, "a", [0, 1])),
    ).toBe("uploadPartCopy");
    expect(await cap((c) => appAdapter.getCors(c))).toBe("corsReadable");
  });
});
