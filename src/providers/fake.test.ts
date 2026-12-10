import { describe, expect, test } from "vitest";
import { ObjectsError } from "../shared/types.js";
import { createFakeAdapter } from "./fake.js";

const ctx = {};
const enc = (s: string) => new TextEncoder().encode(s);

describe("fake adapter", () => {
  test("stores, heads, gets and lists what it was given", async () => {
    const a = createFakeAdapter();
    await a.put(ctx, "u/a.txt", "hello", {
      contentLength: 5,
      contentType: "text/plain",
    });
    await a.put(ctx, "u/b.txt", enc("hi"), { contentLength: 2 });
    await a.put(ctx, "z.txt", "x", { contentLength: 1 });
    expect(await a.head(ctx, "u/a.txt")).toMatchObject({
      size: 5,
      contentType: "text/plain",
    });
    expect(await a.head(ctx, "nope")).toBeNull();
    expect(await (await a.get(ctx, "u/a.txt")).text()).toBe("hello");
    const ranged = await a.get(ctx, "u/a.txt", { range: [1, 3] });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe("ell");
    const page1 = await a.list(ctx, "u/", { limit: 1 });
    expect(page1.items.map((i) => i.key)).toEqual(["u/a.txt"]);
    const page2 = await a.list(ctx, "u/", { limit: 1, cursor: page1.cursor });
    expect(page2.items.map((i) => i.key)).toEqual(["u/b.txt"]);
    expect(page2.cursor).toBeUndefined();
  });
  test("presignPut returns content-length and if-none-match only where capable", async () => {
    const o = { ttl: 60, signedAt: 0, contentLength: 7, ifNoneMatch: true };
    expect((await createFakeAdapter().presignPut(ctx, "k", o)).headers).toEqual(
      { "content-length": "7", "if-none-match": "*" },
    );
    const without = createFakeAdapter({
      capabilities: { signedContentLength: false, conditionalPut: false },
    });
    expect((await without.presignPut(ctx, "k", o)).headers).toEqual({});
  });
  test("copies and deletes", async () => {
    const a = createFakeAdapter();
    await a.put(ctx, "a", "data", { contentLength: 4 });
    await a.copy(ctx, "a", "b", { contentType: "text/plain" });
    expect(a.objects.get("b")?.contentType).toBe("text/plain");
    await a.deleteMany(ctx, ["a", "b"]);
    expect(a.objects.size).toBe(0);
  });
  test("assembles a multipart upload", async () => {
    const a = createFakeAdapter();
    const id = await a.createMultipart(ctx, "big", {});
    const e2 = await a.uploadPart(
      ctx,
      "big",
      id,
      2,
      new Response("world").body as ReadableStream,
      5,
    );
    const e1 = await a.uploadPart(
      ctx,
      "big",
      id,
      1,
      new Response("hello ").body as ReadableStream,
      6,
    );
    await a.completeMultipart(ctx, "big", id, [
      { partNumber: 1, etag: e1 },
      { partNumber: 2, etag: e2 },
    ]);
    expect(await (await a.get(ctx, "big")).text()).toBe("hello world");
  });
  test("presign returns deterministic fake:// urls", async () => {
    const a = createFakeAdapter();
    const o = { ttl: 60, signedAt: 1000 };
    expect(await a.presignGet(ctx, "a b", o)).toBe(
      await a.presignGet(ctx, "a b", o),
    );
    expect(await a.presignGet(ctx, "a b", o)).toMatch(/^fake:\/\/get\/a%20b\?/);
  });
  test("asking for overrides without the capability throws CAPABILITY", async () => {
    const a = createFakeAdapter({ capabilities: { responseOverrides: false } });
    await expect(
      a.presignGet(ctx, "k", { ttl: 1, signedAt: 1, filename: "x.pdf" }),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "responseOverrides" },
    });
  });
  test("stored headers without the capability throw CAPABILITY", async () => {
    const a = createFakeAdapter({ capabilities: { storedHeaders: false } });
    const refused = {
      data: { code: "CAPABILITY", capability: "storedHeaders" },
    };
    const o = { ttl: 1, signedAt: 1 };
    await expect(
      a.presignPut(ctx, "k", { ...o, contentDisposition: "attachment" }),
    ).rejects.toMatchObject(refused);
    await expect(
      a.put(ctx, "k", "v", { contentLength: 1, cacheControl: "no-store" }),
    ).rejects.toMatchObject(refused);
    await expect(
      a.createMultipart(ctx, "k", { cacheControl: "no-store" }),
    ).rejects.toMatchObject(refused);
    await expect(
      a.presignPut(ctx, "k", { ...o, contentType: "text/plain" }),
    ).resolves.toMatchObject({ headers: { "content-type": "text/plain" } });
  });
  test("replays scripted failures, then recovers", async () => {
    const a = createFakeAdapter();
    const err = new ObjectsError("PROVIDER", "boom");
    a.fail("put", 2, err);
    await expect(a.put(ctx, "k", "v", { contentLength: 1 })).rejects.toBe(err);
    await expect(a.put(ctx, "k", "v", { contentLength: 1 })).rejects.toBe(err);
    await a.put(ctx, "k", "v", { contentLength: 1 });
    expect(a.objects.has("k")).toBe(true);
  });
  test("a range starting past the end is refused with 416, as S3 does", async () => {
    const a = createFakeAdapter();
    await a.put(ctx, "k", "hello", { contentLength: 5 });
    await expect(a.get(ctx, "k", { range: [5, 9] })).rejects.toMatchObject({
      data: { code: "PROVIDER", providerCode: "InvalidRange", status: 416 },
    });
    // A range running past the end is cut short, as S3 cuts it.
    const tail = await a.get(ctx, "k", { range: [3, 99] });
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-range")).toBe("bytes 3-4/5");
    expect(await tail.text()).toBe("lo");
  });
  test("keeps its own copy of the bytes it was given", async () => {
    const a = createFakeAdapter();
    const body = enc("hello");
    await a.put(ctx, "k", body, { contentLength: 5 });
    body.fill(0);
    expect(await (await a.get(ctx, "k")).text()).toBe("hello");
  });
  test("presignPut returns every write header the uploader must send, as the S3 adapter does", async () => {
    const headers = (
      await createFakeAdapter().presignPut(ctx, "k", {
        ttl: 60,
        signedAt: 0,
        contentType: "text/plain",
        cacheControl: "no-store",
        contentDisposition: "attachment",
      })
    ).headers;
    expect(headers).toEqual({
      "content-type": "text/plain",
      "cache-control": "no-store",
      "content-disposition": "attachment",
    });
  });
  test("presignGet carries a content type override", async () => {
    const a = createFakeAdapter();
    const o = { ttl: 60, signedAt: 1000 };
    expect(
      await a.presignGet(ctx, "k", { ...o, contentType: "text/csv" }),
    ).toMatch(/contentType=text%2Fcsv/);
  });
  test("fail takes only an adapter method's name", () => {
    const a = createFakeAdapter();
    // @ts-expect-error: a misspelt method would never fire.
    a.fail("puts", 1, new ObjectsError("PROVIDER", "boom"));
  });
  test("lists in UTF-8 byte order, as S3 does", async () => {
    const a = createFakeAdapter();
    for (const key of ["u/\u{1F600}", "u/\uFF21", "u/z"]) {
      await a.put({}, key, "x", { contentLength: 1 });
    }
    const first = await a.list({}, "u/", { limit: 2 });
    expect(first.items.map((i) => i.key)).toEqual(["u/z", "u/\uFF21"]);
    const rest = await a.list({}, "u/", { limit: 2, cursor: first.cursor });
    expect(rest.items.map((i) => i.key)).toEqual(["u/\u{1F600}"]);
  });
});
