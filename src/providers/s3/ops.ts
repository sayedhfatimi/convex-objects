import type { Capabilities } from "../../shared/types.js";
import { xmlBlocks, xmlText } from "../../shared/xml.js";
import type {
  AdapterContext,
  ObjectAdapter,
  ObjectMeta,
  PutBody,
  SignOptions,
  WriteHeaders,
} from "../types.js";
import { assertOk, capabilityError, okXml, providerError } from "./errors.js";
import { presign, send, targetOf } from "./sign.js";
import { objectUrl, type S3Target } from "./target.js";

/** S3 caps `DeleteObjects` at 1000 keys a request. */
const DELETE_BATCH = 1000;

/** The URL of the bucket itself, with a query (list, batch delete, CORS). */
export function bucketUrl(t: S3Target, query: Record<string, string>): string {
  // objectUrl always ends the path with "/<key>"; an empty key leaves the bucket root.
  return objectUrl(t, "", query);
}

/** The write headers as S3 request headers, lower-case, only those given. */
export function writeHeaders(o: WriteHeaders): Record<string, string> {
  const h: Record<string, string> = {};
  if (o.contentType !== undefined) h["content-type"] = o.contentType;
  if (o.cacheControl !== undefined) h["cache-control"] = o.cacheControl;
  if (o.contentDisposition !== undefined) {
    h["content-disposition"] = o.contentDisposition;
  }
  return h;
}

/** A link lifetime S3 accepts (whole seconds, at least 1) within the store's `maxLinkTtl`. */
export function checkTtl(caps: Capabilities, ttl: number): void {
  if (!Number.isInteger(ttl) || ttl < 1) {
    throw new Error(`link ttl must be a whole number of seconds, got ${ttl}`);
  }
  if (ttl > caps.maxLinkTtl) {
    throw capabilityError(
      "maxLinkTtl",
      `a link lifetime of ${ttl} s (the most is ${caps.maxLinkTtl} s)`,
    );
  }
}

export async function presignPut(
  caps: Capabilities,
  ctx: AdapterContext,
  key: string,
  o: SignOptions & WriteHeaders,
): Promise<{ url: string; headers: Record<string, string> }> {
  checkTtl(caps, o.ttl);
  const t = targetOf(ctx);
  const headers = writeHeaders(o);
  // Where the store enforces signed headers, the uploader can't send another
  // type; elsewhere (MaxIO rejects them) only `host` is signed and the
  // headers still go out, so the object gets them.
  const signHeaders = caps.signedContentType && Object.keys(headers).length > 0;
  const url = await presign(t, "PUT", objectUrl(t, key), {
    ttl: o.ttl,
    signedAt: o.signedAt,
    ...(signHeaders ? { headers } : {}),
  });
  return { url, headers };
}

// RFC 5987 attr-char: encodeURIComponent leaves ' ( ) * unescaped.
const encodeRfc5987 = (s: string) =>
  encodeURIComponent(s).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * `Content-Disposition` per RFC 6266: an ASCII `filename` fallback (anything
 * outside printable ASCII, `"` and `\` become `_`) and the exact name as
 * `filename*=UTF-8''…`.
 */
export function contentDisposition(
  disposition: "inline" | "attachment",
  filename?: string,
): string {
  if (filename === undefined) return disposition;
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(filename)}`;
}

export async function presignGet(
  caps: Capabilities,
  ctx: AdapterContext,
  key: string,
  o: Parameters<ObjectAdapter["presignGet"]>[2],
): Promise<string> {
  checkTtl(caps, o.ttl);
  const wantsOverride =
    o.filename !== undefined ||
    o.disposition !== undefined ||
    o.contentType !== undefined;
  if (wantsOverride && !caps.responseOverrides) {
    throw capabilityError("responseOverrides", "response overrides");
  }
  if (o.requireExpiry && !caps.expiringLinks) {
    throw capabilityError("expiringLinks", "expiring links");
  }
  const t = targetOf(ctx);
  const query: Record<string, string> = {};
  if (o.filename !== undefined || o.disposition !== undefined) {
    query["response-content-disposition"] = contentDisposition(
      o.disposition ?? "attachment",
      o.filename,
    );
  }
  if (o.contentType !== undefined) {
    query["response-content-type"] = o.contentType;
  }
  return presign(t, "GET", objectUrl(t, key, query), {
    ttl: o.ttl,
    signedAt: o.signedAt,
  });
}

export async function head(
  ctx: AdapterContext,
  key: string,
): Promise<ObjectMeta | null> {
  const res = await send(ctx, objectUrl(targetOf(ctx), key), {
    method: "HEAD",
  });
  if (res.status === 404) return null;
  // A HEAD reply has no body, so the status text stands in for the S3 Code.
  if (!res.ok) throw providerError(ctx, res.status, "", res.statusText);
  const contentType = res.headers.get("content-type");
  const lastModified = res.headers.get("last-modified");
  return {
    size: Number(res.headers.get("content-length") ?? 0),
    etag: res.headers.get("etag") ?? "",
    ...(contentType === null ? {} : { contentType }),
    lastModified: lastModified === null ? 0 : Date.parse(lastModified),
  };
}

/** The reply with its body unread (a stream): bytes are never buffered here. */
export async function get(
  ctx: AdapterContext,
  key: string,
  o?: { range?: [number, number] },
): Promise<Response> {
  const res = await send(ctx, objectUrl(targetOf(ctx), key), {
    method: "GET",
    ...(o?.range
      ? { headers: { range: `bytes=${o.range[0]}-${o.range[1]}` } }
      : {}),
  });
  await assertOk(ctx, res);
  return res;
}

export async function put(
  ctx: AdapterContext,
  key: string,
  body: PutBody,
  o: WriteHeaders & { contentLength: number },
): Promise<{ etag: string }> {
  const res = await send(ctx, objectUrl(targetOf(ctx), key), {
    method: "PUT",
    headers: { ...writeHeaders(o), "content-length": String(o.contentLength) },
    body,
  });
  await assertOk(ctx, res);
  return { etag: res.headers.get("etag") ?? "" };
}

// `encoding-type=url`: keys come back percent-encoded, with a space as "+".
const urlDecode = (s: string) => decodeURIComponent(s.replace(/\+/g, " "));

export async function list(
  ctx: AdapterContext,
  prefix: string,
  o: { cursor?: string; limit: number },
): Promise<Awaited<ReturnType<ObjectAdapter["list"]>>> {
  const query: Record<string, string> = {
    "list-type": "2",
    "encoding-type": "url",
    prefix,
    "max-keys": String(o.limit),
  };
  if (o.cursor !== undefined) query["continuation-token"] = o.cursor;
  const res = await send(ctx, bucketUrl(targetOf(ctx), query), {
    method: "GET",
  });
  const body = await okXml(ctx, res);
  // Only a reply that says it is url-encoded is decoded: MaxIO ignores
  // `encoding-type` and sends raw keys, where "+" is a plus.
  const encoded = xmlText(body, "EncodingType") === "url";
  const items = xmlBlocks(body, "Contents").map((c) => ({
    key: encoded
      ? urlDecode(xmlText(c, "Key") ?? "")
      : (xmlText(c, "Key") ?? ""),
    size: Number(xmlText(c, "Size") ?? 0),
    etag: xmlText(c, "ETag") ?? "",
    lastModified: Date.parse(xmlText(c, "LastModified") ?? ""),
  }));
  const next = xmlText(body, "NextContinuationToken");
  return xmlText(body, "IsTruncated") === "true" && next
    ? { items, cursor: next }
    : { items };
}

export async function deleteOne(
  ctx: AdapterContext,
  key: string,
): Promise<void> {
  const res = await send(ctx, objectUrl(targetOf(ctx), key), {
    method: "DELETE",
  });
  await assertOk(ctx, res);
}

export const escapeXml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[c] as string,
  );

async function sha256Base64(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  let binary = "";
  for (const b of new Uint8Array(digest)) binary += String.fromCharCode(b);
  return btoa(binary);
}

/**
 * `POST ?delete` in batches of 1000, with `x-amz-checksum-sha256` in place of
 * `Content-MD5` (no MD5 in WebCrypto; the spike found both MinIO and MaxIO
 * accept it). Stores without batch delete get one `DELETE` per key.
 */
export async function deleteMany(
  caps: Capabilities,
  ctx: AdapterContext,
  keys: string[],
): Promise<{ failed: { key: string; code: string }[] }> {
  const failed: { key: string; code: string }[] = [];
  if (!caps.batchDelete) {
    for (const key of keys) {
      try {
        await deleteOne(ctx, key);
      } catch (e) {
        const message = (e as { data?: { message?: string } }).data?.message;
        failed.push({ key, code: message?.split(" ")[0] ?? "Error" });
      }
    }
    return { failed };
  }
  const url = bucketUrl(targetOf(ctx), { delete: "" });
  for (let i = 0; i < keys.length; i += DELETE_BATCH) {
    const batch = keys.slice(i, i + DELETE_BATCH);
    const body = `<Delete><Quiet>true</Quiet>${batch
      .map((k) => `<Object><Key>${escapeXml(k)}</Key></Object>`)
      .join("")}</Delete>`;
    const res = await send(ctx, url, {
      method: "POST",
      headers: {
        "content-type": "application/xml",
        "x-amz-checksum-sha256": await sha256Base64(body),
      },
      body,
    });
    const reply = await okXml(ctx, res);
    for (const e of xmlBlocks(reply, "Error")) {
      failed.push({
        key: xmlText(e, "Key") ?? "",
        code: xmlText(e, "Code") ?? "Error",
      });
    }
  }
  return { failed };
}

/** `x-amz-copy-source`: `/<bucket>/<key>`, each segment percent-encoded. */
export function copySource(bucket: string, key: string): string {
  return `/${encodeURIComponent(bucket)}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * Server-side copy, from this target's bucket or `fromTarget`'s (same
 * endpoint and credentials). A new `contentType` replaces the metadata
 * (`REPLACE`), along with `cacheControl`; a `REPLACE` resets every header it
 * doesn't name, so `cacheControl` alone is refused rather than dropping the type.
 */
export async function copy(
  ctx: AdapterContext,
  fromKey: string,
  toKey: string,
  o?: { contentType?: string; cacheControl?: string; fromTarget?: S3Target },
): Promise<{ etag: string }> {
  const t = targetOf(ctx);
  if (o?.cacheControl !== undefined && o.contentType === undefined) {
    throw new Error(
      "copy: cacheControl needs contentType too (a metadata REPLACE resets the type)",
    );
  }
  const headers: Record<string, string> = {
    "x-amz-copy-source": copySource(o?.fromTarget?.bucket ?? t.bucket, fromKey),
  };
  if (o?.contentType !== undefined) {
    headers["x-amz-metadata-directive"] = "REPLACE";
    Object.assign(
      headers,
      writeHeaders({
        contentType: o.contentType,
        ...(o.cacheControl === undefined
          ? {}
          : { cacheControl: o.cacheControl }),
      }),
    );
  }
  const res = await send(ctx, objectUrl(t, toKey), { method: "PUT", headers });
  const body = await okXml(ctx, res);
  return { etag: xmlText(body, "ETag") ?? "" };
}
