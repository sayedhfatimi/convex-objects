import { describe, expect, test } from "vitest";
import { checkStore } from "../../component/check.js";
import type { ProviderName, StoreConfig } from "../../shared/types.js";
import { adapterFor } from "../registry.js";
import type { AdapterContext } from "../types.js";
import { createS3Adapter } from "./index.js";
import { resolveTarget } from "./target.js";

/**
 * `S3_TEST_TARGETS`: `[{ name, preset, endpoint, accessKeyId, secretAccessKey,
 * bucket, region?, cors? }]` (scripts/s3-up.sh prints it for MinIO and MaxIO;
 * docs/verified-live.md shows one for real buckets).
 */
type TestTarget = {
  name: string;
  preset: Exclude<ProviderName, "convex">;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** The bucket's region, where the provider signs with one (AWS S3, B2). */
  region?: string;
  /** The bucket has CORS rules (the example page's, say); default none. */
  cors?: boolean;
};

const targets: TestTarget[] = JSON.parse(process.env.S3_TEST_TARGETS ?? "[]");

const MiB = 1024 * 1024;
const run = `it-${Date.now().toString(36)}`;

function setup(t: TestTarget) {
  const store: StoreConfig = {
    provider: t.preset,
    endpoint: t.endpoint,
    bucket: t.bucket,
    ...(t.region === undefined ? {} : { region: t.region }),
    keyPrefix: "",
    linkTtl: 3600,
    uploadTtl: 900,
    pendingTtl: 86_400,
    immutable: false,
    tombstoneRetention: 0,
    multipartThreshold: 0,
    partSize: 0,
    streamCopyMax: 0,
  };
  const ctx: AdapterContext = {
    target: resolveTarget(
      store,
      { accessKeyId: t.accessKeyId, secretAccessKey: t.secretAccessKey },
      t.name,
    ),
  };
  return { adapter: adapterFor(store), ctx, store };
}

const bytes = (n: number, seed = 1) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 0xff;
  return b;
};

const stream = (b: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(b);
      c.close();
    },
  });

/**
 * A presigned PUT as a browser sends it: the returned headers, except
 * `content-length`, which the runtime sets from the body (a browser forbids
 * setting it), so a body of another length goes out with its own length.
 */
async function sendPut(
  put: { url: string; headers: Record<string, string> },
  body: Uint8Array<ArrayBuffer> | string,
): Promise<number> {
  const { "content-length": _, ...headers } = put.headers;
  const res = await fetch(put.url, { method: "PUT", headers, body });
  await res.body?.cancel();
  return res.status;
}

const signedHeaders = (url: string) =>
  new URL(url).searchParams.get("X-Amz-SignedHeaders") ?? "";

if (targets.length === 0) {
  // CI sets REQUIRE_S3_TARGETS=1: there a missing target fails the run.
  if (process.env.REQUIRE_S3_TARGETS === "1") {
    test("S3 integration needs S3_TEST_TARGETS", () => {
      expect.fail("REQUIRE_S3_TARGETS=1, but S3_TEST_TARGETS is not set");
    });
  } else {
    test.skip("S3 integration (set S3_TEST_TARGETS to run)", () => {});
  }
}

describe.each(targets)("S3 adapter on $name", (t) => {
  const { adapter, ctx, store } = setup(t);
  const caps = adapter.capabilities;
  const key = (k: string) => `${run}/${t.name}/${k}`;

  test("presigned key with space, plus, unicode and = round-trips", async () => {
    const k = key("venue=binance/a b+c/café ✓=1.txt");
    const body = "awkward";
    const put = await adapter.presignPut(ctx, k, {
      ttl: 600,
      signedAt: Date.now(),
      contentType: "text/plain",
    });
    const up = await fetch(put.url, {
      method: "PUT",
      headers: put.headers,
      body,
    });
    expect(up.status).toBe(200);
    const url = await adapter.presignGet(ctx, k, {
      ttl: 600,
      signedAt: Date.now(),
    });
    const got = await fetch(url);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe(body);
    const listed = await adapter.list(ctx, key("venue=binance/"), {
      limit: 10,
    });
    expect(listed.items.map((i) => i.key)).toEqual([k]);
    expect((await adapter.head(ctx, k))?.contentType).toBe("text/plain");
  });

  test("a download filename is served where the store honours overrides", async () => {
    const k = key("report.pdf");
    await adapter.put(ctx, k, "%PDF", { contentLength: 4 });
    const ask = {
      ttl: 600,
      signedAt: Date.now(),
      filename: 'q3 "final" résumé.pdf',
      contentType: "application/pdf",
    };
    if (!caps.responseOverrides) {
      await expect(adapter.presignGet(ctx, k, ask)).rejects.toMatchObject({
        data: { code: "CAPABILITY", capability: "responseOverrides" },
      });
      return;
    }
    const res = await fetch(await adapter.presignGet(ctx, k, ask));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename="q3 _final_ r_sum_.pdf"; filename*=UTF-8''q3%20%22final%22%20r%C3%A9sum%C3%A9.pdf`,
    );
    expect(await res.text()).toBe("%PDF");
  });

  test("signed content type is enforced only where the capability says so", async () => {
    const k = key("typed.json");
    const put = await adapter.presignPut(ctx, k, {
      ttl: 600,
      signedAt: Date.now(),
      contentType: "application/json",
    });
    expect(put.headers["content-type"]).toBe("application/json");
    const signed = new URL(put.url).searchParams.get("X-Amz-SignedHeaders");
    const other = await fetch(put.url, {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    if (caps.signedContentType) {
      expect(signed).toBe("content-type;host");
      expect(other.status).toBe(403);
    } else {
      expect(signed).toBe("host");
      expect(other.status).toBe(200);
    }
    const right = await fetch(put.url, {
      method: "PUT",
      headers: put.headers,
      body: "{}",
    });
    expect(right.status).toBe(200);
    expect((await adapter.head(ctx, k))?.contentType).toBe("application/json");
  });

  test("a signed content-length refuses a body of another length where the capability says so", async () => {
    const sign = (k: string) =>
      adapter.presignPut(ctx, key(k), {
        ttl: 600,
        signedAt: Date.now(),
        contentType: "application/octet-stream",
        contentLength: 10,
      });
    const bigger = await sign("sized/bigger.bin");
    const status = await sendPut(bigger, bytes(15));
    if (caps.signedContentLength) {
      expect(signedHeaders(bigger.url)).toContain("content-length");
      expect(bigger.headers["content-length"]).toBe("10");
      expect(status).toBe(403);
    } else {
      // Residual risk (documented): a bigger body is taken within uploadTtl.
      expect(signedHeaders(bigger.url)).not.toContain("content-length");
      expect(bigger.headers["content-length"]).toBeUndefined();
      expect(status).toBe(200);
    }
    expect(await sendPut(await sign("sized/exact.bin"), bytes(10))).toBe(200);
    expect((await adapter.head(ctx, key("sized/exact.bin")))?.size).toBe(10);
  });

  test("a signed If-None-Match refuses a second PUT where the capability says so", async () => {
    const k = key("once.txt");
    const put = await adapter.presignPut(ctx, k, {
      ttl: 600,
      signedAt: Date.now(),
      contentType: "text/plain",
      ifNoneMatch: true,
    });
    expect(await sendPut(put, "first")).toBe(200);
    const again = await sendPut(put, "again");
    const got = await (await adapter.get(ctx, k)).text();
    if (caps.conditionalPut) {
      expect(put.headers["if-none-match"]).toBe("*");
      expect(again).toBe(412);
      expect(got).toBe("first");
    } else {
      // Residual risk (documented): a same-size swap after verification.
      expect(put.headers["if-none-match"]).toBeUndefined();
      expect(again).toBe(200);
      expect(got).toBe("again");
    }
  });

  test("a plain link takes another Content-Type, none, and a second PUT; a hardened link refuses them where the store enforces signed headers", async () => {
    const sign = (k: string, plain: boolean) =>
      adapter.presignPut(ctx, key(k), {
        ttl: 600,
        signedAt: Date.now(),
        contentType: "text/plain",
        ifNoneMatch: true,
        ...(plain ? { plain: true } : {}),
      });
    const put = async (
      url: string,
      body: string,
      headers: Record<string, string>,
    ) => {
      const res = await fetch(url, { method: "PUT", headers, body });
      await res.body?.cancel();
      return res.status;
    };
    const textOf = async (k: string) => (await adapter.get(ctx, key(k))).text();

    // Plain: only host is signed, so each of these is taken.
    const plain = await sign("plain/a.txt", true);
    expect(signedHeaders(plain.url)).toBe("host");
    expect(plain.headers["content-type"]).toBe("text/plain");
    expect(plain.headers["if-none-match"]).toBeUndefined();
    expect(await put(plain.url, "one", plain.headers)).toBe(200);
    expect(await put(plain.url, "two", { "content-type": "image/png" })).toBe(
      200,
    );
    expect((await adapter.head(ctx, key("plain/a.txt")))?.contentType).toBe(
      "image/png",
    );
    // The documented residual: the second PUT replaced the bytes.
    expect(await textOf("plain/a.txt")).toBe("two");
    const bare = await sign("plain/b.txt", true);
    expect(await put(bare.url, "none", {})).toBe(200);
    expect(await adapter.head(ctx, key("plain/b.txt"))).not.toBeNull();

    // Hardened, on fresh links so one result can't colour the next.
    const otherType = await sign("hard/type.txt", false);
    const typeStatus = await put(otherType.url, "x", {
      ...otherType.headers,
      "content-type": "image/png",
    });
    const hard = await sign("hard/twice.txt", false);
    expect(await put(hard.url, "one", hard.headers)).toBe(200);
    const secondStatus = await put(hard.url, "two", hard.headers);
    if (caps.signedContentType) {
      expect(signedHeaders(otherType.url)).toContain("content-type");
      expect(typeStatus).toBe(403);
    } else {
      expect(typeStatus).toBe(200);
    }
    if (caps.conditionalPut) {
      expect(secondStatus).toBe(412);
      expect(await textOf("hard/twice.txt")).toBe("one");
    } else {
      expect(secondStatus).toBe(200);
      expect(await textOf("hard/twice.txt")).toBe("two");
    }
    if (!caps.signedContentType && !caps.conditionalPut) {
      // MaxIO: hardened links are already host-only, same as plain.
      expect(signedHeaders(hard.url)).toBe(signedHeaders(plain.url));
    }
  });

  test("probe: signedContentLength and conditionalPut match what the server does when both are signed", async () => {
    // Sign both regardless of the preset; the preset must agree with the
    // statuses. MinIO: 200/403 and 200/412. MaxIO: 403 to any signed header
    // but host, so both are off.
    const forced = createS3Adapter({
      ...caps,
      signedContentLength: true,
      conditionalPut: true,
    });
    const sign = (
      k: string,
      o: { contentLength?: number; ifNoneMatch?: boolean },
    ) =>
      forced.presignPut(ctx, key(k), { ttl: 600, signedAt: Date.now(), ...o });
    const exact = await sendPut(
      await sign("probe/exact.bin", { contentLength: 10 }),
      bytes(10),
    );
    const bigger = await sendPut(
      await sign("probe/bigger.bin", { contentLength: 10 }),
      bytes(15),
    );
    const once = await sign("probe/once.txt", { ifNoneMatch: true });
    const first = await sendPut(once, "first");
    const second = await sendPut(once, "again");
    const seen = JSON.stringify({ exact, bigger, first, second });
    expect(caps.signedContentLength, seen).toBe(
      exact === 200 && bigger === 403,
    );
    expect(caps.conditionalPut, seen).toBe(first === 200 && second === 412);
  });

  test("multipart through presigned part URLs completes with the right size", async () => {
    const k = key("multi/big.bin");
    const uploadId = await adapter.createMultipart(ctx, k, {
      contentType: "application/octet-stream",
    });
    const parts: { partNumber: number; etag: string }[] = [];
    for (const [partNumber, size] of [
      [1, 5 * MiB],
      [2, 1024],
    ] as const) {
      const url = await adapter.presignPart(ctx, k, uploadId, partNumber, {
        ttl: 600,
        signedAt: Date.now(),
      });
      const res = await fetch(url, {
        method: "PUT",
        body: bytes(size, partNumber),
      });
      expect(res.status).toBe(200);
      parts.push({ partNumber, etag: res.headers.get("etag") ?? "" });
    }
    const done = await adapter.completeMultipart(ctx, k, uploadId, parts);
    expect(done.etag).toMatch(/-2"?$/);
    expect((await adapter.head(ctx, k))?.size).toBe(5 * MiB + 1024);
  });

  test("uploadPartCopy and copy produce identical bytes", async () => {
    // An awkward source key: the copy source header must encode it exactly.
    const src = key("copy/venue=x/src a+b é=1.bin");
    const size = 5 * MiB + 1024;
    const original = bytes(size, 7);
    await adapter.put(ctx, src, stream(original), {
      contentLength: size,
      contentType: "application/octet-stream",
    });

    const whole = key("copy/whole copy=1.bin");
    await adapter.copy(ctx, src, whole);

    const partwise = key("copy/parts copy+1.bin");
    const uploadId = await adapter.createMultipart(ctx, partwise, {});
    const e1 = await adapter.uploadPartCopy(ctx, partwise, uploadId, 1, src, [
      0,
      5 * MiB - 1,
    ]);
    const e2 = await adapter.uploadPartCopy(ctx, partwise, uploadId, 2, src, [
      5 * MiB,
      size - 1,
    ]);
    await adapter.completeMultipart(ctx, partwise, uploadId, [
      { partNumber: 1, etag: e1 },
      { partNumber: 2, etag: e2 },
    ]);

    const read = async (k: string) =>
      new Uint8Array(await (await adapter.get(ctx, k)).arrayBuffer());
    const [a, b] = [await read(whole), await read(partwise)];
    expect(a.length).toBe(size);
    expect(b.length).toBe(size);
    expect(Buffer.compare(a, original)).toBe(0);
    expect(Buffer.compare(b, original)).toBe(0);
  });

  test("copy with a new type replaces the metadata", async () => {
    const src = key("retype/a.txt");
    await adapter.put(ctx, src, "hello", {
      contentLength: 5,
      contentType: "text/plain",
    });
    const dst = key("retype/b.md");
    await adapter.copy(ctx, src, dst, {
      contentType: "text/markdown",
      ...(caps.storedHeaders ? { cacheControl: "max-age=60" } : {}),
    });
    expect((await adapter.head(ctx, dst))?.contentType).toBe("text/markdown");
    const got = await adapter.get(ctx, dst);
    if (caps.storedHeaders) {
      expect(got.headers.get("cache-control")).toBe("max-age=60");
    }
    expect(await got.text()).toBe("hello");
  });

  test("a copy without a type keeps the source's stored type; with one it takes the new type", async () => {
    const src = key("directive/a.json");
    await adapter.put(ctx, src, "{}", {
      contentLength: 2,
      contentType: "application/json",
    });
    const kept = key("directive/kept.bin");
    await adapter.copy(ctx, src, kept);
    expect((await adapter.head(ctx, kept))?.contentType).toBe(
      "application/json",
    );
    const replaced = key("directive/replaced.txt");
    await adapter.copy(ctx, src, replaced, { contentType: "text/plain" });
    expect((await adapter.head(ctx, replaced))?.contentType).toBe("text/plain");
    expect(await (await adapter.get(ctx, replaced)).text()).toBe("{}");
  });

  test("cacheControl and contentDisposition are kept, or refused where the store drops them", async () => {
    const k = key("headers.txt");
    const o = {
      contentLength: 2,
      contentType: "text/plain",
      cacheControl: "max-age=60",
      contentDisposition: "attachment",
    };
    if (!caps.storedHeaders) {
      const refused = { code: "CAPABILITY", capability: "storedHeaders" };
      await expect(adapter.put(ctx, k, "hi", o)).rejects.toMatchObject({
        data: refused,
      });
      await expect(
        adapter.presignPut(ctx, k, {
          ttl: 600,
          signedAt: Date.now(),
          cacheControl: "max-age=60",
        }),
      ).rejects.toMatchObject({ data: refused });
      return;
    }
    await adapter.put(ctx, k, "hi", o);
    const got = await adapter.get(ctx, k);
    expect(got.headers.get("cache-control")).toBe("max-age=60");
    expect(got.headers.get("content-disposition")).toBe("attachment");
    expect(await got.text()).toBe("hi");
  });

  test("ranged get returns 206 with 100 bytes", async () => {
    const k = key("range.bin");
    await adapter.put(ctx, k, bytes(1000), { contentLength: 1000 });
    const res = await adapter.get(ctx, k, { range: [100, 199] });
    expect(res.status).toBe(206);
    const got = new Uint8Array(await res.arrayBuffer());
    expect(got.length).toBe(100);
    expect(Buffer.compare(got, bytes(1000).slice(100, 200))).toBe(0);
  });

  test("list pages with limit 2 over 5 keys", async () => {
    const prefix = key("paged/");
    const keys = [0, 1, 2, 3, 4].map((i) => `${prefix}k${i} =+.txt`);
    for (const k of keys) await adapter.put(ctx, k, "x", { contentLength: 1 });
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await adapter.list(ctx, prefix, {
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      });
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((i) => i.key));
      cursor = page.cursor;
      pages++;
    } while (cursor !== undefined);
    expect(pages).toBe(3);
    expect(seen).toEqual(keys);
  });

  test("every request asks for the identity coding, and the server takes the signature", async () => {
    const codings: (string | undefined)[] = [];
    const rec: AdapterContext = {
      ...ctx,
      fetch: (async (url: string, init: RequestInit) => {
        codings.push(
          (init.headers as Record<string, string>)["accept-encoding"],
        );
        return fetch(url, init);
      }) as typeof fetch,
    };
    // A compressible type, the kind a proxy compresses on the fly.
    const k = key("coding.json");
    const body = JSON.stringify({ lines: Array(40).fill("hello world") });
    const { etag } = await adapter.put(rec, k, body, {
      contentLength: body.length,
      contentType: "application/json",
    });
    const meta = await adapter.head(rec, k);
    expect(meta).toMatchObject({ size: body.length, etag });
    expect(meta?.etag.startsWith("W/")).toBe(false);
    const whole = await adapter.get(rec, k, { ifMatch: etag });
    expect(whole.headers.get("content-length")).toBe(String(body.length));
    expect(await whole.text()).toBe(body);
    const part = await adapter.get(rec, k, { range: [0, 9], ifMatch: etag });
    expect(await part.text()).toBe(body.slice(0, 10));
    const listed = await adapter.list(rec, k, { limit: 1 });
    expect(listed.items).toMatchObject([{ key: k, size: body.length }]);
    if (adapter.capabilities.serverSideCopy) {
      const to = key("coding-copy.json");
      await adapter.copy(rec, k, to, { ifMatch: etag });
      expect(await adapter.head(rec, to)).toMatchObject({ size: body.length });
    }
    await adapter.delete(rec, k);
    expect(codings.length).toBeGreaterThanOrEqual(7);
    expect(codings.every((c) => c === "identity")).toBe(true);
  });

  test("an object stored with a content-encoding of its own is measured at its stored size", async () => {
    const k = key("stored.json.gz");
    const stored = bytes(300, 7);
    const put = await adapter.presignPut(ctx, k, {
      ttl: 900,
      signedAt: Date.now(),
      plain: true,
    });
    const res = await fetch(put.url, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
      },
      body: stored,
    });
    await res.body?.cancel();
    expect(res.status).toBe(200);
    const meta = await adapter.head(ctx, k);
    expect(meta?.size).toBe(300);
    expect(meta?.etag.startsWith("W/")).toBe(false);
  });

  test("deleteMany removes all", async () => {
    const all = await adapter.list(ctx, `${run}/${t.name}/`, { limit: 1000 });
    expect(all.items.length).toBeGreaterThan(5);
    const keys = all.items.map((i) => i.key);
    expect(await adapter.deleteMany(ctx, keys)).toEqual({ failed: [] });
    const after = await adapter.list(ctx, `${run}/${t.name}/`, { limit: 10 });
    expect(after.items).toEqual([]);
  });

  test("abortMultipart and head of a missing key", async () => {
    const k = key("aborted.bin");
    const uploadId = await adapter.createMultipart(ctx, k, {});
    await adapter.abortMultipart(ctx, k, uploadId);
    expect(await adapter.head(ctx, k)).toBeNull();
  });

  test("probe: aborting an unknown, aborted or completed upload; a joined object shows a multipart etag", async () => {
    // What the server answers, as the adapter reports it. Measured
    // 2026-12-09: MaxIO answers 404 NoSuchUpload to all three; MinIO
    // answers 204 to aborting an upload it has aborted or completed. So an
    // abort's answer never proves a join, nor that the upload was still
    // open: the component decides by what is at the key (verify.ts
    // `joinEvidence`), and NoSuchUpload must reach it as an error.
    const answer = (k: string, uploadId: string) =>
      adapter.abortMultipart(ctx, k, uploadId).then(
        () => "ok",
        (e: { data?: { status?: number; providerCode?: string } }) =>
          `${e.data?.status} ${e.data?.providerCode}`,
      );
    const k = key("probe/abort.bin");
    const unknown = await answer(k, "no-such-upload-id");
    const abortedId = await adapter.createMultipart(ctx, k, {});
    await adapter.abortMultipart(ctx, k, abortedId);
    const aborted = await answer(k, abortedId);
    const doneKey = key("probe/joined.bin");
    const doneId = await adapter.createMultipart(ctx, doneKey, {});
    const url = await adapter.presignPart(ctx, doneKey, doneId, 1, {
      ttl: 600,
      signedAt: Date.now(),
    });
    const res = await fetch(url, { method: "PUT", body: bytes(1024) });
    const done = await adapter.completeMultipart(ctx, doneKey, doneId, [
      { partNumber: 1, etag: res.headers.get("etag") ?? "" },
    ]);
    const completed = await answer(doneKey, doneId);
    const seen = JSON.stringify({ unknown, aborted, completed });
    for (const a of [unknown, aborted, completed]) {
      expect(a, seen).toMatch(/^(ok|404 NoSuchUpload)$/);
    }
    expect(unknown, seen).toBe("404 NoSuchUpload");
    // The joined object shows it: a multipart-style etag.
    expect(done.etag).toMatch(/-1"?$/);
    expect((await adapter.head(ctx, doneKey))?.etag).toMatch(/-1"?$/);
  });

  test.skipIf(!caps.corsReadable)(
    "getCors reads the bucket's rules: null without CORS",
    async () => {
      const rules = await adapter.getCors(ctx).catch((e: unknown) => e);
      // R2 lets only an admin token read CORS rules, not the bucket-scoped
      // object token the docs prescribe.
      if (t.preset === "r2" && rules instanceof Error) {
        expect(rules.message).toMatch(/AccessDenied/);
        return;
      }
      if (t.cors) {
        expect((rules as unknown[] | null)?.length).toBeGreaterThan(0);
      } else {
        expect(rules).toBeNull();
      }
    },
  );

  test("a wrong secret fails with PROVIDER and the secret scrubbed", async () => {
    const bad: AdapterContext = {
      target: {
        ...(ctx.target as NonNullable<AdapterContext["target"]>),
        credentials: {
          accessKeyId: t.accessKeyId,
          secretAccessKey: "not-the-secret-0123456789",
        },
      },
    };
    const err = await adapter
      .list(bad, "", { limit: 1 })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ data: { code: "PROVIDER" } });
    const message = (err as { data: { message: string } }).data.message;
    expect(message).toMatch(/\(HTTP 403\)/);
    expect(message).not.toContain("not-the-secret-0123456789");
  });

  describe("bucket check", () => {
    const named = (
      store: ReturnType<typeof setup>["store"],
      open: Parameters<typeof checkStore>[3],
      origins = ["https://app.example.com"],
    ) =>
      checkStore(
        { name: "it", config: store, adapter, caps: adapter.capabilities },
        "it",
        origins,
        open,
      );
    const openWith = (secret = t.secretAccessKey, bucket = t.bucket) =>
      (async (onCredentials) => {
        const credentials = {
          accessKeyId: t.accessKeyId,
          secretAccessKey: secret,
        };
        onCredentials(credentials);
        return {
          target: resolveTarget({ ...store, bucket }, credentials, t.name),
        };
      }) satisfies Parameters<typeof checkStore>[3];
    const by = (r: Awaited<ReturnType<typeof named>>, n: string) =>
      r.checks.find((c) => c.name === n);

    test("a healthy bucket: everything works, cors reports what it can read, the probe is gone", async () => {
      const report = await named(store, openWith());
      for (const n of ["credentials", "bucket", "write", "read", "delete"]) {
        expect(by(report, n), JSON.stringify(report)).toMatchObject({
          ok: true,
        });
      }
      expect(by(report, "clock")?.ok, JSON.stringify(report)).toBe(true);
      const cors = by(report, "cors");
      if (!caps.corsReadable) {
        expect(cors).toMatchObject({ ok: true });
        expect(cors?.detail).toMatch(
          /not readable through this provider's API/,
        );
      } else if (
        t.preset === "r2" &&
        /^not readable with this key/.test(cors?.detail ?? "")
      ) {
        // R2's object token can't read CORS: the dashboard's to show.
        expect(cors).toMatchObject({ ok: true });
      } else if (t.cors) {
        // The rules were read and judged: not missing, and not an error.
        expect(cors?.detail, JSON.stringify(report)).not.toMatch(
          /no CORS rules|\(HTTP \d+\)/,
        );
      } else {
        expect(cors).toMatchObject({ ok: false });
        expect(cors?.detail).toMatch(/no CORS rules/);
      }
      const left = await adapter.list(ctx, ".convex-objects-check/", {
        limit: 10,
      });
      expect(left.items).toEqual([]);
    });

    test("a wrong secret fails credentials, scrubbed", async () => {
      const report = await named(store, openWith("not-the-secret-0123456789"));
      expect(by(report, "credentials")).toMatchObject({ ok: false });
      expect(JSON.stringify(report)).not.toContain("not-the-secret-0123456789");
      expect(by(report, "write")?.detail).toMatch(/^not run/);
    });

    test("a missing bucket says to create it", async () => {
      const report = await named(
        store,
        openWith(t.secretAccessKey, `${run}-nope`),
      );
      expect(by(report, "bucket"), JSON.stringify(report)).toMatchObject({
        ok: false,
      });
      expect(by(report, "bucket")?.fix).toMatch(/Create the bucket/);
    });
  });
});
