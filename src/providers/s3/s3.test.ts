import { describe, expect, test } from "vitest";
import completeXml from "../../../test/fixtures/s3/complete-multipart-upload.xml?raw";
import corsXml from "../../../test/fixtures/s3/cors-configuration.xml?raw";
import deleteXml from "../../../test/fixtures/s3/delete-result.xml?raw";
import errorXml from "../../../test/fixtures/s3/error.xml?raw";
import listXml from "../../../test/fixtures/s3/list-objects-v2.xml?raw";
import type { ProviderName, StoreConfig } from "../../shared/types.js";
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
