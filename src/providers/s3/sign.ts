import { AwsClient } from "aws4fetch";
import type { AdapterContext } from "../types.js";
import { encodeRfc3986 } from "./http.js";
import type { S3Target } from "./target.js";

/**
 * One `AwsClient` per target object: a call resolves its target once, so every
 * signature it makes (a batch of part URLs, the pages of a delete) shares the
 * client and its cached signing key. `retries: 0`, because `aws4fetch` retries
 * 10 times by default, which would multiply with the caller's own retries.
 */
const clients = new WeakMap<S3Target, AwsClient>();

export function clientFor(t: S3Target): AwsClient {
  let client = clients.get(t);
  if (!client) {
    const { accessKeyId, secretAccessKey, sessionToken } = t.credentials;
    client = new AwsClient({
      accessKeyId,
      secretAccessKey,
      ...(sessionToken === undefined ? {} : { sessionToken }),
      service: "s3",
      region: t.region,
      retries: 0,
    });
    clients.set(t, client);
  }
  return client;
}

export function targetOf(ctx: AdapterContext): S3Target {
  if (!ctx.target) throw new Error("the S3 adapter needs ctx.target");
  return ctx.target;
}

/** SigV4's `YYYYMMDDTHHMMSSZ` for a time in ms. */
export function amzDate(at: number): string {
  return new Date(at).toISOString().replace(/[:-]|\.\d{3}/g, "");
}

/**
 * A presigned URL valid for `ttl` seconds from `signedAt` (the caller's clock;
 * never read here). With `headers`, every one of them is signed into
 * `X-Amz-SignedHeaders` (`allHeaders`; `aws4fetch` otherwise skips
 * `content-type`) and the uploader must send them exactly.
 */
export async function presign(
  t: S3Target,
  method: "GET" | "PUT",
  url: string,
  o: { ttl: number; signedAt: number; headers?: Record<string, string> },
): Promise<string> {
  const u = new URL(url);
  u.searchParams.set("X-Amz-Expires", String(o.ttl));
  const signed = await clientFor(t).sign(u.toString(), {
    method,
    ...(o.headers ? { headers: o.headers } : {}),
    aws: {
      service: "s3",
      region: t.region,
      signQuery: true,
      allHeaders: o.headers !== undefined,
      datetime: amzDate(o.signedAt),
    },
  });
  return withCanonicalQuery(signed.url);
}

/**
 * `URLSearchParams` writes a space as "+", which some S3 servers read as a
 * literal plus; rewrite the query the way SigV4 canonicalises it (`%20`).
 */
function withCanonicalQuery(url: string): string {
  const u = new URL(url);
  u.search = [...u.searchParams]
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");
  return u.toString();
}

export type SendInit = {
  method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE";
  headers?: Record<string, string>;
  body?: ReadableStream | Uint8Array | string;
};

/**
 * Sign a request with an `Authorization` header (payload `UNSIGNED-PAYLOAD`, so
 * a streamed body is never hashed or buffered) and send it through
 * `ctx.fetch`. A stream goes out with `duplex: "half"` and the caller's
 * `content-length`.
 *
 * Every request asks for `accept-encoding: identity`. A runtime's `fetch`
 * may ask for gzip by default, and a proxy in front of the store (R2's, for
 * one) then compresses a compressible type on the fly: no `content-length`,
 * a weak ETag, and a HEAD that can't measure the object. A caller may ask for
 * another coding with its own `accept-encoding`. Either way the header is
 * added after signing, so a runtime or proxy that rewrites it never breaks
 * the signature.
 */
export async function send(
  ctx: AdapterContext,
  url: string,
  init: SendInit,
): Promise<Response> {
  const t = targetOf(ctx);
  const { "accept-encoding": coding = "identity", ...given } =
    init.headers ?? {};
  const signed = await clientFor(t).sign(url, {
    method: init.method,
    headers: { ...given, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
    aws: { service: "s3", region: t.region },
  });
  // Start from the caller's headers: a runtime's `Request` may drop
  // `content-length`, which is never signed, so it is safe to put back.
  const headers: Record<string, string> = { ...given };
  signed.headers.forEach((v, k) => {
    headers[k] = v;
  });
  headers["accept-encoding"] = coding;
  const request: RequestInit & { duplex?: "half" } = {
    method: init.method,
    headers,
  };
  if (init.body !== undefined) {
    request.body = init.body as BodyInit;
    if (init.body instanceof ReadableStream) request.duplex = "half";
  }
  const res = await (ctx.fetch ?? fetch)(signed.url, request);
  try {
    ctx.onReply?.(res.headers);
  } catch {
    // An observer (the bucket check's clock) never fails the request.
  }
  return res;
}
