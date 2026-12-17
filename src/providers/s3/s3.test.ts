import { describe, expect, test } from "vitest";
import completeXml from "../../../test/fixtures/s3/complete-multipart-upload.xml?raw";
import corsXml from "../../../test/fixtures/s3/cors-configuration.xml?raw";
import deleteXml from "../../../test/fixtures/s3/delete-result.xml?raw";
import errorXml from "../../../test/fixtures/s3/error.xml?raw";
import listXml from "../../../test/fixtures/s3/list-objects-v2.xml?raw";
import { isPermanent } from "../../component/verify.js";
import {
  ObjectsError,
  type ProviderName,
  type StoreConfig,
} from "../../shared/types.js";
import { adapterFor } from "../registry.js";
import type { AdapterContext } from "../types.js";
import { resolveTarget } from "./target.js";

const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const creds = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: SECRET };

const store = (provider: ProviderName): StoreConfig => ({
  provider,
  endpoint: "http://127.0.0.1:9000",
  bucket: "bkt",
  keyPrefix: "",
  linkTtl: 3600,
  uploadTtl: 900,
  pendingTtl: 86_400,
  immutable: false,
  tombstoneRetention: 0,
  multipartThreshold: 0,
  partSize: 0,
  streamCopyMax: 0,
});

type Call = { url: string; init: RequestInit };

/** A fetch that records each call and answers from `replies` in order (the last one repeats). */
function stub(...replies: (() => Response)[]) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (!reply) throw new Error("no reply scripted");
    return reply();
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

function setup(provider: ProviderName, ...replies: (() => Response)[]) {
  const s = store(provider);
  const { calls, fetchFn } = stub(...replies);
  const ctx: AdapterContext = {
    target: resolveTarget(s, creds, "x"),
    fetch: fetchFn,
  };
  return { adapter: adapterFor(s), ctx, calls };
}

const xml =
  (body: string, status = 200) =>
  () =>
    new Response(body, {
      status,
      headers: { "content-type": "application/xml" },
    });

const signedAt = Date.UTC(2026, 11, 9, 12, 34, 56, 789);

describe("presignPut", () => {
  test("MinIO signs content-type into the URL and lists it in headers", async () => {
    const { adapter, ctx } = setup("minio");
    const { url, headers } = await adapter.presignPut(ctx, "u/a.json", {
      ttl: 900,
      signedAt,
      contentType: "application/json",
    });
    const q = new URL(url).searchParams;
    expect(q.get("X-Amz-SignedHeaders")).toBe("content-type;host");
    expect(q.get("X-Amz-Expires")).toBe("900");
    expect(headers).toEqual({ "content-type": "application/json" });
  });

  test("MaxIO signs host only but still returns the content-type to send", async () => {
    const { adapter, ctx } = setup("maxio");
    const { url, headers } = await adapter.presignPut(ctx, "u/a.json", {
      ttl: 900,
      signedAt,
      contentType: "application/json",
    });
    expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(headers).toEqual({ "content-type": "application/json" });
  });

  test("without signedContentType every write header is returned unsigned", async () => {
    const { adapter, ctx } = setup("custom");
    const { url, headers } = await adapter.presignPut(ctx, "u/a.json", {
      ttl: 900,
      signedAt,
      contentType: "application/json",
      cacheControl: "max-age=60",
    });
    expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(headers).toEqual({
      "content-type": "application/json",
      "cache-control": "max-age=60",
    });
  });

  test("X-Amz-Date is signedAt, formatted", async () => {
    const { adapter, ctx } = setup("minio");
    const { url } = await adapter.presignPut(ctx, "k", { ttl: 60, signedAt });
    const q = new URL(url).searchParams;
    expect(q.get("X-Amz-Date")).toBe("20261209T123456Z");
    expect(q.get("X-Amz-Credential")).toBe(
      "AKIAIOSFODNN7EXAMPLE/20261209/us-east-1/s3/aws4_request",
    );
  });

  test("a lifetime beyond maxLinkTtl throws CAPABILITY", async () => {
    const { adapter, ctx } = setup("minio");
    await expect(
      adapter.presignPut(ctx, "k", { ttl: 604_801, signedAt }),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "maxLinkTtl" },
    });
  });

  test("MinIO signs contentLength as content-length and returns it", async () => {
    const { adapter, ctx } = setup("minio");
    const { url, headers } = await adapter.presignPut(ctx, "u/a.bin", {
      ttl: 900,
      signedAt,
      contentLength: 1234,
    });
    expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;host",
    );
    expect(headers["content-length"]).toBe("1234");
  });

  test("S3 signs ifNoneMatch as if-none-match: * alongside content-type", async () => {
    const s: StoreConfig = {
      ...store("s3"),
      region: "eu-west-1",
      addressing: "path",
    };
    const adapter = adapterFor(s);
    const ctx: AdapterContext = { target: resolveTarget(s, creds, "x") };
    const { url, headers } = await adapter.presignPut(ctx, "u/a.json", {
      ttl: 900,
      signedAt,
      contentType: "application/json",
      contentLength: 2,
      ifNoneMatch: true,
    });
    expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host;if-none-match",
    );
    expect(headers).toEqual({
      "content-type": "application/json",
      "content-length": "2",
      "if-none-match": "*",
    });
  });

  test("a store without signedContentLength or conditionalPut neither signs nor returns them", async () => {
    for (const provider of ["maxio", "custom"] as const) {
      const { adapter, ctx } = setup(provider);
      const { url, headers } = await adapter.presignPut(ctx, "u/a.json", {
        ttl: 900,
        signedAt,
        contentType: "application/json",
        contentLength: 2,
        ifNoneMatch: true,
      });
      expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toBe("host");
      expect(headers).toEqual({ "content-type": "application/json" });
    }
  });

  test("a contentLength that is not a whole number of bytes throws", async () => {
    const { adapter, ctx } = setup("minio");
    await expect(
      adapter.presignPut(ctx, "k", { ttl: 60, signedAt, contentLength: -1 }),
    ).rejects.toThrow(/contentLength/);
  });
});

describe("presignGet", () => {
  test("a filename on MaxIO throws CAPABILITY naming responseOverrides", async () => {
    const { adapter, ctx } = setup("maxio");
    await expect(
      adapter.presignGet(ctx, "u/a.pdf", {
        ttl: 60,
        signedAt,
        filename: "a b.pdf",
      }),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "responseOverrides" },
    });
  });

  test("MinIO puts an RFC 6266 disposition and the type override in the query", async () => {
    const { adapter, ctx } = setup("minio");
    const url = await adapter.presignGet(ctx, "u/a.pdf", {
      ttl: 60,
      signedAt,
      filename: 'résumé "1".pdf',
      contentType: "application/pdf",
    });
    const q = new URL(url).searchParams;
    expect(q.get("response-content-disposition")).toBe(
      `attachment; filename="r_sum_ _1_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%221%22.pdf`,
    );
    expect(q.get("response-content-type")).toBe("application/pdf");
    expect(q.get("X-Amz-SignedHeaders")).toBe("host");
    // Spaces go out as %20 (as SigV4 canonicalises them), never "+".
    expect(new URL(url).search).not.toContain("+");
    expect(new URL(url).search).toContain("attachment%3B%20filename%3D");
  });

  test("the key's awkward characters are encoded once in the path", async () => {
    const { adapter, ctx } = setup("minio");
    const url = await adapter.presignGet(ctx, "venue=x/a b+c/é.txt", {
      ttl: 60,
      signedAt,
    });
    expect(new URL(url).pathname).toBe("/bkt/venue%3Dx/a%20b%2Bc/%C3%A9.txt");
  });
});

describe("list", () => {
  test("decodes url-encoded keys and returns the continuation token", async () => {
    const { adapter, ctx, calls } = setup("minio", xml(listXml));
    const page = await adapter.list(ctx, "venue=binance/", {
      limit: 3,
      cursor: "prev+token/=",
    });
    expect(page.items.map((i) => i.key)).toEqual([
      "venue=binance/day=2026-12-01/part=00.parquet",
      "venue=binance/my report final.json",
      "venue=binance/café ✓.txt",
    ]);
    expect(page.items[0]).toMatchObject({
      size: 1048576,
      etag: '"9b2cf535f27731c974343645a3985328"',
      lastModified: Date.parse("2026-12-02T00:05:11.000Z"),
    });
    expect(page.cursor).toBe("1ueGcxLPRx1Tr/XYExHnhbYLgveDs2J/wm36Hy4vbOwM=");
    const q = new URL(calls[0]?.url ?? "").searchParams;
    expect(q.get("list-type")).toBe("2");
    expect(q.get("encoding-type")).toBe("url");
    expect(q.get("prefix")).toBe("venue=binance/");
    expect(q.get("max-keys")).toBe("3");
    expect(q.get("continuation-token")).toBe("prev+token/=");
  });
});

describe("list without encoding", () => {
  test("keys are taken as sent when the reply has no EncodingType (MaxIO)", async () => {
    const raw =
      "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a b+c=é.txt</Key><Size>1</Size><ETag>&quot;e&quot;</ETag><LastModified>2026-12-09T00:00:00.000Z</LastModified></Contents></ListBucketResult>";
    const { adapter, ctx } = setup("maxio", xml(raw));
    const page = await adapter.list(ctx, "", { limit: 10 });
    expect(page.items.map((i) => i.key)).toEqual(["a b+c=é.txt"]);
    expect(page.cursor).toBeUndefined();
  });
});

describe("deleteMany", () => {
  test("1001 keys take two requests, each with a sha256 checksum", async () => {
    const { adapter, ctx, calls } = setup(
      "minio",
      xml("<DeleteResult></DeleteResult>"),
    );
    const keys = Array.from({ length: 1001 }, (_, i) => `k/${i}`);
    expect(await adapter.deleteMany(ctx, keys)).toEqual({ failed: [] });
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(new URL(c.url).search).toBe("?delete=");
      expect(c.init.method).toBe("POST");
      const h = c.init.headers as Record<string, string>;
      expect(h["x-amz-checksum-sha256"]).toMatch(/^[A-Za-z0-9+/]{43}=$/);
      expect(h["x-amz-sdk-checksum-algorithm"]).toBe("SHA256");
      expect(h["content-md5"]).toBeUndefined();
    }
    expect(String(calls[0]?.init.body).match(/<Object>/g)).toHaveLength(1000);
    expect(String(calls[1]?.init.body).match(/<Object>/g)).toHaveLength(1);
  });

  test("per-key errors come back as failed", async () => {
    const { adapter, ctx } = setup("minio", xml(deleteXml));
    expect(await adapter.deleteMany(ctx, ["u/a b+c/old.json"])).toEqual({
      failed: [{ key: "u/locked/keep.json", code: "AccessDenied" }],
    });
  });
});

describe("multipart", () => {
  test("completeMultipart: a 200 carrying <Error> throws PROVIDER", async () => {
    const { adapter, ctx } = setup("minio", xml(errorXml, 200));
    await expect(
      adapter.completeMultipart(ctx, "u/big.bin", "up-1", [
        { partNumber: 1, etag: '"a"' },
      ]),
    ).rejects.toMatchObject({ data: { code: "PROVIDER" } });
  });

  test("completeMultipart sends parts in order and returns the etag", async () => {
    const { adapter, ctx, calls } = setup("minio", xml(completeXml));
    const out = await adapter.completeMultipart(ctx, "u/big.bin", "up 1", [
      { partNumber: 2, etag: '"b"' },
      { partNumber: 1, etag: '"a"' },
    ]);
    expect(out.etag).toBe('"3858f62230ac3c915f300c664312c11f-9"');
    expect(new URL(calls[0]?.url ?? "").searchParams.get("uploadId")).toBe(
      "up 1",
    );
    expect(String(calls[0]?.init.body)).toBe(
      "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>&quot;a&quot;</ETag></Part><Part><PartNumber>2</PartNumber><ETag>&quot;b&quot;</ETag></Part></CompleteMultipartUpload>",
    );
  });
});

describe("capabilities", () => {
  test("a store without a capability refuses the call with CAPABILITY", async () => {
    const custom = setup("custom");
    await expect(
      custom.adapter.copy(custom.ctx, "a", "b"),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "serverSideCopy" },
    });
    await expect(
      custom.adapter.createMultipart(custom.ctx, "a", {}),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "multipart" },
    });
    const gcs = setup("gcs");
    await expect(
      gcs.adapter.uploadPartCopy(gcs.ctx, "a", "u", 1, "b", [0, 1]),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "uploadPartCopy" },
    });
    await expect(custom.adapter.getCors(custom.ctx)).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "corsReadable" },
    });
    expect(custom.calls).toHaveLength(0);
  });

  test("a store without batch delete deletes key by key", async () => {
    const { adapter, ctx, calls } = setup(
      "custom",
      () => new Response(null, { status: 204 }),
      xml("<Error><Code>AccessDenied</Code></Error>", 403),
    );
    expect(await adapter.deleteMany(ctx, ["a", "b"])).toEqual({
      failed: [{ key: "b", code: "AccessDenied" }],
    });
    expect(calls.map((c) => c.init.method)).toEqual(["DELETE", "DELETE"]);
  });
});

describe("errors", () => {
  test("a 403 reply's message has the secret scrubbed", async () => {
    const body = `<?xml version="1.0"?><Error><Code>SignatureDoesNotMatch</Code><Message>expected key ${SECRET}</Message></Error>`;
    const { adapter, ctx } = setup("minio", xml(body, 403));
    const err = await adapter
      .list(ctx, "", { limit: 1 })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ data: { code: "PROVIDER" } });
    const message = (err as { data: { message: string } }).data.message;
    expect(message).toContain("SignatureDoesNotMatch (HTTP 403)");
    expect(message).toContain("[redacted]");
    expect(message).not.toContain(SECRET);
  });

  test("head is null on 404", async () => {
    const { adapter, ctx } = setup(
      "minio",
      () => new Response(null, { status: 404 }),
    );
    expect(await adapter.head(ctx, "nope")).toBeNull();
  });

  test("an onReply observer that throws does not fail the request", async () => {
    const { adapter, ctx } = setup(
      "minio",
      () => new Response(null, { status: 404 }),
    );
    ctx.onReply = () => {
      throw new Error("observer broke");
    };
    expect(await adapter.head(ctx, "nope")).toBeNull();
  });
});

describe("getCors", () => {
  test("null for NoSuchCORSConfiguration", async () => {
    const { adapter, ctx } = setup(
      "minio",
      xml(
        "<Error><Code>NoSuchCORSConfiguration</Code><Message>none</Message></Error>",
        404,
      ),
    );
    expect(await adapter.getCors(ctx)).toBeNull();
  });

  test("reads every rule's repeated tags", async () => {
    const { adapter, ctx } = setup("minio", xml(corsXml));
    expect(await adapter.getCors(ctx)).toEqual([
      {
        origins: ["https://app.example.com"],
        methods: ["PUT", "GET"],
        headers: ["*"],
        expose: ["ETag"],
      },
    ]);
  });
});

const stored = { code: "CAPABILITY", capability: "storedHeaders" };

describe("storedHeaders", () => {
  test("MaxIO refuses cacheControl and contentDisposition before any request", async () => {
    const { adapter, ctx, calls } = setup("maxio");
    await expect(
      adapter.presignPut(ctx, "k", {
        ttl: 60,
        signedAt,
        cacheControl: "max-age=1",
      }),
    ).rejects.toMatchObject({ data: stored });
    await expect(
      adapter.put(ctx, "k", "x", {
        contentLength: 1,
        contentDisposition: "inline",
      }),
    ).rejects.toMatchObject({ data: stored });
    await expect(
      adapter.createMultipart(ctx, "k", { cacheControl: "max-age=1" }),
    ).rejects.toMatchObject({ data: stored });
    await expect(
      adapter.copy(ctx, "a", "b", {
        contentType: "text/plain",
        cacheControl: "max-age=1",
      }),
    ).rejects.toMatchObject({ data: stored });
    expect(calls).toHaveLength(0);
  });

  test("MaxIO still takes a content type", async () => {
    const { adapter, ctx } = setup(
      "maxio",
      () => new Response(null, { status: 200, headers: { etag: '"e"' } }),
    );
    expect(
      await adapter.put(ctx, "k", "x", {
        contentLength: 1,
        contentType: "text/plain",
      }),
    ).toEqual({ etag: '"e"' });
  });
});

describe("streams", () => {
  const ok = () =>
    new Response(null, { status: 200, headers: { etag: '"e"' } });
  const body = () =>
    new ReadableStream<Uint8Array>({ start: (c) => c.close() });

  test("put passes the caller's stream through with duplex half and its length", async () => {
    const { adapter, ctx, calls } = setup("minio", ok);
    const s = body();
    await adapter.put(ctx, "k", s, { contentLength: 1234 });
    const init = calls[0]?.init as RequestInit & { duplex?: string };
    expect(init.body).toBe(s);
    expect(init.duplex).toBe("half");
    expect((init.headers as Record<string, string>)["content-length"]).toBe(
      "1234",
    );
  });

  test("uploadPart passes the caller's stream through with duplex half and its length", async () => {
    const { adapter, ctx, calls } = setup("minio", ok);
    const s = body();
    expect(await adapter.uploadPart(ctx, "k", "up", 3, s, 5_242_880)).toBe(
      '"e"',
    );
    const init = calls[0]?.init as RequestInit & { duplex?: string };
    expect(init.body).toBe(s);
    expect(init.duplex).toBe("half");
    expect((init.headers as Record<string, string>)["content-length"]).toBe(
      "5242880",
    );
    const q = new URL(calls[0]?.url ?? "").searchParams;
    expect([q.get("partNumber"), q.get("uploadId")]).toEqual(["3", "up"]);
  });
});

describe("copy", () => {
  const copied = xml(
    "<CopyObjectResult><ETag>&quot;c&quot;</ETag></CopyObjectResult>",
  );

  test("the copy source encodes each segment of an awkward key", async () => {
    const { adapter, ctx, calls } = setup("minio", copied);
    expect(await adapter.copy(ctx, "venue=x/a b+c/é.txt", "dst")).toEqual({
      etag: '"c"',
    });
    const h = calls[0]?.init.headers as Record<string, string>;
    expect(h["x-amz-copy-source"]).toBe("/bkt/venue%3Dx/a%20b%2Bc/%C3%A9.txt");
    expect(h["x-amz-metadata-directive"]).toBeUndefined();
  });

  test("a type-less copy is sent with no metadata directive and no type, pinned to the source", async () => {
    const { adapter, ctx, calls } = setup("minio", copied);
    await adapter.copy(ctx, "a", "b", { ifMatch: '"e1"' });
    const h = calls[0]?.init.headers as Record<string, string>;
    expect(h["x-amz-metadata-directive"]).toBeUndefined();
    expect(h["content-type"]).toBeUndefined();
    expect(h["cache-control"]).toBeUndefined();
    expect(h["x-amz-copy-source-if-match"]).toBe('"e1"');
  });

  test("a typed copy REPLACEs with the type; cacheControl or a disposition without one still throws", async () => {
    const { adapter, ctx, calls } = setup("minio", copied);
    await adapter.copy(ctx, "a", "b", {
      contentType: "image/webp",
      cacheControl: "max-age=1",
    });
    const h = calls[0]?.init.headers as Record<string, string>;
    expect(h["x-amz-metadata-directive"]).toBe("REPLACE");
    expect(h["content-type"]).toBe("image/webp");
    expect(h["cache-control"]).toBe("max-age=1");
    for (const o of [
      { cacheControl: "max-age=1" },
      { contentDisposition: "inline" },
    ]) {
      await expect(adapter.copy(ctx, "a", "b", o)).rejects.toThrow(
        /need contentType too/,
      );
    }
    expect(calls).toHaveLength(1);
  });

  test("uploadPartCopy encodes the source the same way and sends the range", async () => {
    const { adapter, ctx, calls } = setup(
      "minio",
      xml("<CopyPartResult><ETag>&quot;p&quot;</ETag></CopyPartResult>"),
    );
    expect(
      await adapter.uploadPartCopy(ctx, "dst", "up", 1, "a b+c/é=1", [0, 99]),
    ).toBe('"p"');
    const h = calls[0]?.init.headers as Record<string, string>;
    expect(h["x-amz-copy-source"]).toBe("/bkt/a%20b%2Bc/%C3%A9%3D1");
    expect(h["x-amz-copy-source-range"]).toBe("bytes=0-99");
  });

  test("a source on another endpoint is refused", async () => {
    const { adapter, ctx, calls } = setup("minio", copied);
    const other = resolveTarget(
      { ...store("minio"), endpoint: "http://elsewhere:9000" },
      creds,
      "y",
    );
    await expect(
      adapter.copy(ctx, "a", "b", { fromTarget: other }),
    ).rejects.toThrow(/endpoint/);
    expect(calls).toHaveLength(0);
  });

  test("a source bucket on the same endpoint is used", async () => {
    const { adapter, ctx, calls } = setup("minio", copied);
    const other = resolveTarget(
      { ...store("minio"), bucket: "src" },
      creds,
      "y",
    );
    await adapter.copy(ctx, "a", "b", { fromTarget: other });
    const h = calls[0]?.init.headers as Record<string, string>;
    expect(h["x-amz-copy-source"]).toBe("/src/a");
  });
});

describe("missing ETag", () => {
  const bare = () => new Response(null, { status: 200 });
  const provider = { data: { code: "PROVIDER" } };

  test("put, uploadPart, copy and completeMultipart throw PROVIDER", async () => {
    const a = setup("minio", bare);
    await expect(
      a.adapter.put(a.ctx, "k", "x", { contentLength: 1 }),
    ).rejects.toMatchObject(provider);
    const stream = new ReadableStream({ start: (c) => c.close() });
    await expect(
      a.adapter.uploadPart(a.ctx, "k", "u", 1, stream, 0),
    ).rejects.toMatchObject(provider);
    const c = setup("minio", xml("<CopyObjectResult></CopyObjectResult>"));
    await expect(c.adapter.copy(c.ctx, "a", "b")).rejects.toMatchObject(
      provider,
    );
    const m = setup(
      "minio",
      xml("<CompleteMultipartUploadResult></CompleteMultipartUploadResult>"),
    );
    await expect(
      m.adapter.completeMultipart(m.ctx, "k", "u", [
        { partNumber: 1, etag: '"a"' },
      ]),
    ).rejects.toMatchObject(provider);
  });
});

describe("abortMultipart", () => {
  test("a 404 NoSuchUpload throws PROVIDER with its code, never counts as aborted", async () => {
    // An upload the provider no longer knows was aborted, expired or joined:
    // the caller decides which (verify.ts), so the adapter must say so.
    const { adapter, ctx } = setup(
      "minio",
      xml("<Error><Code>NoSuchUpload</Code></Error>", 404),
    );
    await expect(adapter.abortMultipart(ctx, "k", "u")).rejects.toMatchObject({
      data: { code: "PROVIDER", providerCode: "NoSuchUpload", status: 404 },
    });
  });

  test("a 204 is aborted", async () => {
    const { adapter, ctx } = setup(
      "minio",
      () => new Response(null, { status: 204 }),
    );
    await expect(
      adapter.abortMultipart(ctx, "k", "u"),
    ).resolves.toBeUndefined();
  });

  test("any other 404 throws PROVIDER", async () => {
    const { adapter, ctx } = setup(
      "minio",
      xml("<Error><Code>NoSuchBucket</Code></Error>", 404),
    );
    await expect(adapter.abortMultipart(ctx, "k", "u")).rejects.toMatchObject({
      data: { code: "PROVIDER", providerCode: "NoSuchBucket", status: 404 },
    });
  });
});

describe("deleteMany without batchDelete", () => {
  test("a failure that isn't a provider reply is rethrown", async () => {
    const { calls, fetchFn } = stub();
    const s = store("custom");
    const ctx: AdapterContext = {
      target: resolveTarget(s, creds, "x"),
      fetch: (async (...args: Parameters<typeof fetchFn>) => {
        await fetchFn(...args).catch(() => undefined);
        throw new TypeError("network down");
      }) as typeof fetch,
    };
    await expect(adapterFor(s).deleteMany(ctx, ["a", "b"])).rejects.toThrow(
      "network down",
    );
    expect(calls).toHaveLength(1);
  });
});

describe("provider errors carry structured data", () => {
  test("the S3 Code and HTTP status are fields, not only text", async () => {
    const { adapter, ctx } = setup("minio", xml(errorXml, 403));
    await expect(adapter.list(ctx, "", { limit: 1 })).rejects.toMatchObject({
      data: {
        code: "PROVIDER",
        providerCode: "SignatureDoesNotMatch",
        status: 403,
      },
    });
  });
});

describe("presignPut with plain", () => {
  const s3: StoreConfig = {
    ...store("s3"),
    region: "eu-west-1",
    addressing: "path",
  };

  test("signs host only, even with a type, a length and ifNoneMatch, and advises the type", async () => {
    const adapter = adapterFor(s3);
    const ctx: AdapterContext = { target: resolveTarget(s3, creds, "x") };
    const { url, headers } = await adapter.presignPut(ctx, "u/a.json", {
      ttl: 900,
      signedAt,
      contentType: "application/json",
      contentLength: 2,
      ifNoneMatch: true,
      plain: true,
    });
    expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(headers).toEqual({ "content-type": "application/json" });
  });

  test("with no type there is nothing to advise", async () => {
    const adapter = adapterFor(s3);
    const ctx: AdapterContext = { target: resolveTarget(s3, creds, "x") };
    const { url, headers } = await adapter.presignPut(ctx, "u/a.bin", {
      ttl: 900,
      signedAt,
      plain: true,
    });
    expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(headers).toEqual({});
  });

  test("without plain the link is signed as before", async () => {
    const adapter = adapterFor(s3);
    const ctx: AdapterContext = { target: resolveTarget(s3, creds, "x") };
    const { url } = await adapter.presignPut(ctx, "u/a.json", {
      ttl: 900,
      signedAt,
      contentType: "application/json",
      contentLength: 2,
      ifNoneMatch: true,
      plain: false,
    });
    expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host;if-none-match",
    );
  });
});

describe("content coding", () => {
  /** The headers a call went out with, lower-case. */
  const sent = (c: Call) => c.init.headers as Record<string, string>;
  /** The header names in the call's SigV4 `Authorization`. */
  const signedNames = (c: Call) =>
    /SignedHeaders=([^,]+)/.exec(sent(c).authorization ?? "")?.[1] ?? "";

  test("every request asks for the identity coding, outside the signature", async () => {
    const { adapter, ctx, calls } = setup(
      "minio",
      () => new Response(null, { status: 500 }),
    );
    const quiet = (p: Promise<unknown>) => p.catch(() => undefined);
    await quiet(adapter.head(ctx, "a.json"));
    await quiet(adapter.get(ctx, "a.json"));
    await quiet(adapter.get(ctx, "a.json", { range: [0, 9], ifMatch: '"e"' }));
    await quiet(adapter.put(ctx, "a.json", "{}", { contentLength: 2 }));
    await quiet(adapter.list(ctx, "", { limit: 1 }));
    await quiet(adapter.delete(ctx, "a.json"));
    await quiet(adapter.deleteMany(ctx, ["a.json"]));
    await quiet(adapter.copy(ctx, "a.json", "b.json", { ifMatch: '"e"' }));
    await quiet(adapter.createMultipart(ctx, "big", {}));
    await quiet(
      adapter.uploadPart(ctx, "big", "up", 1, new Blob(["x"]).stream(), 1),
    );
    await quiet(adapter.uploadPartCopy(ctx, "big", "up", 2, "a.json", [0, 1]));
    await quiet(
      adapter.completeMultipart(ctx, "big", "up", [
        { partNumber: 1, etag: '"a"' },
      ]),
    );
    await quiet(adapter.abortMultipart(ctx, "big", "up"));
    await quiet(adapter.getCors(ctx));
    expect(calls).toHaveLength(14);
    for (const c of calls) {
      expect(sent(c)["accept-encoding"]).toBe("identity");
      expect(signedNames(c)).toMatch(/host/);
      expect(signedNames(c)).not.toMatch(/accept-encoding/);
    }
  });

  test("presigned links sign no accept-encoding", async () => {
    const { adapter, ctx } = setup("minio");
    const put = await adapter.presignPut(ctx, "a.json", {
      ttl: 900,
      signedAt,
      contentType: "application/json",
    });
    const get = await adapter.presignGet(ctx, "a.json", { ttl: 900, signedAt });
    for (const url of [put.url, get]) {
      expect(new URL(url).searchParams.get("X-Amz-SignedHeaders")).not.toMatch(
        /accept-encoding/,
      );
    }
    expect(put.headers).not.toHaveProperty("accept-encoding");
  });

  /** A HEAD answered the way a proxy compressing on the fly answers it. */
  const encoded = (headers: Record<string, string>) => () =>
    new Response(null, {
      status: 200,
      headers: {
        "content-type": "application/json",
        "last-modified": "Wed, 16 Dec 2026 10:00:00 GMT",
        ...headers,
      },
    });

  test("a gzipped HEAD (no length, a weak etag) is not measured: it throws a PROVIDER error a retry may fix", async () => {
    const { adapter, ctx } = setup(
      "r2",
      encoded({ "content-encoding": "gzip", etag: 'W/"abc"' }),
    );
    const err = await adapter.head(ctx, "a.json").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ObjectsError);
    const data = (err as ObjectsError).data;
    expect(data.code).toBe("PROVIDER");
    expect(data.providerCode).toBe("UnmeasuredReply");
    expect(isPermanent(data)).toBe(false);
    expect(data.message).toMatch(/no content-length/);
  });

  test("a HEAD with a length but a weak etag is not measured", async () => {
    const { adapter, ctx } = setup(
      "r2",
      encoded({ "content-length": "120", etag: 'W/"abc"' }),
    );
    await expect(adapter.head(ctx, "a.json")).rejects.toMatchObject({
      data: { code: "PROVIDER", providerCode: "UnmeasuredReply" },
    });
  });

  test("a HEAD with a strong etag but no length is not measured", async () => {
    const { adapter, ctx } = setup("r2", encoded({ etag: '"abc"' }));
    await expect(adapter.head(ctx, "a.json")).rejects.toMatchObject({
      data: { code: "PROVIDER", providerCode: "UnmeasuredReply" },
    });
  });

  test("an object stored with a content-encoding is measured: its length and strong etag are the stored bytes'", async () => {
    const { adapter, ctx } = setup(
      "r2",
      encoded({
        "content-encoding": "gzip",
        "content-length": "667",
        etag: '"abc"',
      }),
    );
    expect(await adapter.head(ctx, "a.json")).toMatchObject({
      size: 667,
      etag: '"abc"',
    });
  });

  test("a store that decompresses for identity (an object stored gzipped) is measured from a second HEAD that takes gzip", async () => {
    const { adapter, ctx, calls } = setup(
      "gcs",
      // Asked for identity: served decompressed, so no length to read.
      encoded({ etag: 'W/"abc"' }),
      // Asked for gzip: the stored bytes, their length and strong etag.
      encoded({
        "content-encoding": "gzip",
        "content-length": "667",
        etag: '"abc"',
      }),
    );
    expect(await adapter.head(ctx, "a.json")).toMatchObject({
      size: 667,
      etag: '"abc"',
    });
    expect(calls.map((c) => sent(c)["accept-encoding"])).toEqual([
      "identity",
      "gzip",
    ]);
    // The second HEAD's coding is outside the signature too.
    expect(signedNames(calls[1] as Call)).not.toMatch(/accept-encoding/);
  });

  test("a HEAD that takes gzip is never measured when it was compressed on the way", async () => {
    const { adapter, ctx, calls } = setup(
      "r2",
      encoded({ "content-encoding": "gzip", etag: 'W/"abc"' }),
    );
    await expect(adapter.head(ctx, "a.json")).rejects.toMatchObject({
      data: { providerCode: "UnmeasuredReply" },
    });
    expect(calls).toHaveLength(2);
  });

  test("a HEAD with no etag is not measured, even with a length", async () => {
    const { adapter, ctx, calls } = setup(
      "r2",
      encoded({ "content-length": "120" }),
    );
    const err = await adapter.head(ctx, "a.json").catch((e: unknown) => e);
    expect(err).toMatchObject({
      data: { code: "PROVIDER", providerCode: "UnmeasuredReply" },
    });
    expect((err as ObjectsError).data.message).toMatch(/no ETag/);
    expect(calls).toHaveLength(2);
  });

  test("the gzip HEAD is refused when its etag isn't the identity reply's, unweakened", async () => {
    const { adapter, ctx } = setup(
      "gcs",
      encoded({ etag: 'W/"abc"' }),
      encoded({
        "content-encoding": "gzip",
        "content-length": "667",
        etag: '"other"',
      }),
    );
    await expect(adapter.head(ctx, "a.json")).rejects.toMatchObject({
      data: { providerCode: "UnmeasuredReply" },
    });
  });

  test("the gzip HEAD is refused when the identity reply had no etag, unless the store says it is stored gzipped", async () => {
    const gzip = {
      "content-encoding": "gzip",
      "content-length": "667",
      etag: '"abc"',
    };
    const plain = setup("gcs", encoded({}), encoded(gzip));
    await expect(plain.adapter.head(plain.ctx, "a.json")).rejects.toMatchObject(
      { data: { providerCode: "UnmeasuredReply" } },
    );
    const stored = {
      "x-goog-stored-content-encoding": "gzip",
      "x-goog-stored-content-length": "667",
    };
    const said = setup("gcs", encoded(stored), encoded({ ...gzip, ...stored }));
    expect(await said.adapter.head(said.ctx, "a.json")).toMatchObject({
      size: 667,
      etag: '"abc"',
    });
  });

  test("the store's word that it is stored gzipped counts only with its stored length", async () => {
    const gzip = {
      "content-encoding": "gzip",
      "content-length": "667",
      etag: '"abc"',
      "x-goog-stored-content-encoding": "gzip",
    };
    const wrong = setup(
      "gcs",
      encoded({}),
      encoded({ ...gzip, "x-goog-stored-content-length": "700" }),
    );
    await expect(wrong.adapter.head(wrong.ctx, "a.json")).rejects.toMatchObject(
      { data: { providerCode: "UnmeasuredReply" } },
    );
    const none = setup("gcs", encoded({}), encoded(gzip));
    await expect(none.adapter.head(none.ctx, "a.json")).rejects.toMatchObject({
      data: { providerCode: "UnmeasuredReply" },
    });
  });

  test("an empty object measures 0 bytes", async () => {
    const { adapter, ctx } = setup(
      "r2",
      encoded({
        "content-length": "0",
        etag: '"d41d8cd98f00b204e9800998ecf8427e"',
      }),
    );
    expect(await adapter.head(ctx, "a.json")).toMatchObject({ size: 0 });
  });
});
