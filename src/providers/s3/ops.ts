import { type Capabilities, ObjectsError } from "../../shared/types.js";
import { xmlBlocks, xmlText } from "../../shared/xml.js";
import type {
  AdapterContext,
  ObjectAdapter,
  ObjectMeta,
  PutBody,
  PutConditions,
  SignOptions,
  WriteHeaders,
} from "../types.js";
import {
  assertOk,
  capabilityError,
  okXml,
  providerError,
  requireEtag,
} from "./errors.js";
import {
  bucketUrl,
  checkStoredHeaders,
  checkTtl,
  copySource,
  encodeRfc3986,
  escapeXml,
  writeHeaders,
} from "./http.js";
import { presign, send, targetOf } from "./sign.js";
import { objectUrl, type S3Target } from "./target.js";

/** S3 caps `DeleteObjects` at 1000 keys a request. */
const DELETE_BATCH = 1000;

export async function presignPut(
  caps: Capabilities,
  ctx: AdapterContext,
  key: string,
  o: SignOptions & WriteHeaders & PutConditions,
): Promise<{ url: string; headers: Record<string, string> }> {
  checkTtl(caps, o.ttl);
  checkStoredHeaders(caps, o);
  const { contentLength } = o;
  if (
    contentLength !== undefined &&
    (!Number.isInteger(contentLength) || contentLength < 0)
  ) {
    throw new Error(
      `contentLength must be a whole number of bytes, got ${contentLength}`,
    );
  }
  const t = targetOf(ctx);
  const written = writeHeaders(o);
  if (o.plain) {
    // Host only: the uploader may send any headers, so the type is advice.
    return {
      url: await presign(t, "PUT", objectUrl(t, key), {
        ttl: o.ttl,
        signedAt: o.signedAt,
      }),
      headers: { ...written },
    };
  }
  // Where the store enforces signed headers, the uploader can't send another
  // type; elsewhere (MaxIO rejects them) the write headers are left unsigned
  // and still go out, so the object gets them.
  const signed: Record<string, string> = caps.signedContentType
    ? { ...written }
    : {};
  // The size and the condition are only worth sending signed: unsigned, the
  // uploader could drop them. Without the capability they are left out.
  if (contentLength !== undefined && caps.signedContentLength) {
    signed["content-length"] = String(contentLength);
  }
  if (o.ifNoneMatch && caps.conditionalPut) signed["if-none-match"] = "*";
  const url = await presign(t, "PUT", objectUrl(t, key), {
    ttl: o.ttl,
    signedAt: o.signedAt,
    ...(Object.keys(signed).length > 0 ? { headers: signed } : {}),
  });
  return { url, headers: { ...written, ...signed } };
}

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
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeRfc3986(filename)}`;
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

/**
 * Why a HEAD reply can't be taken as the stored object's size and ETag, or
 * `null`. A reply compressed on the way (despite `accept-encoding: identity`)
 * has no `content-length` and a weak ETag; so has one decompressed on the
 * way. An object stored with a `content-encoding`, served as stored, has
 * both, so that header alone proves nothing. No ETag at all is unmeasured
 * too, as a write without one is (`requireEtag`).
 */
function unmeasured(h: Headers): string | null {
  const length = h.get("content-length");
  const etag = h.get("etag");
  const why: string[] = [];
  if (length === null || !/^\d+$/.test(length.trim())) {
    why.push("no content-length");
  }
  if (etag === null || etag.trim() === "") why.push("no ETag");
  else if (etag.trim().startsWith("W/")) why.push(`a weak ETag (${etag})`);
  if (why.length === 0) return null;
  const coding = h.get("content-encoding");
  const via =
    coding === null || coding.trim().toLowerCase() === "identity"
      ? ""
      : `, content-encoding ${coding}`;
  return `${why.join(" and ")}${via}`;
}

/** Strips `W/` from an ETag: a proxy that recodes a reply weakens its ETag. */
const unweakened = (etag: string) => etag.trim().replace(/^W\//, "");

/**
 * Whether the gzip reply is the object the identity reply was about: the
 * same ETag but for a `W/`, or the store says it is stored gzipped (GCS's
 * `x-goog-stored-content-encoding`) at the length the reply gives
 * (`x-goog-stored-content-length`).
 */
function sameStored(identity: Headers, gzip: Headers): boolean {
  const a = identity.get("etag");
  const b = gzip.get("etag");
  if (a !== null && b !== null && unweakened(a) === unweakened(b)) return true;
  return (
    gzip.get("x-goog-stored-content-encoding")?.trim().toLowerCase() ===
      "gzip" &&
    gzip.get("x-goog-stored-content-length")?.trim() ===
      gzip.get("content-length")?.trim()
  );
}

async function headAs(
  ctx: AdapterContext,
  key: string,
  coding: "identity" | "gzip",
): Promise<Response | null> {
  const res = await send(ctx, objectUrl(targetOf(ctx), key), {
    method: "HEAD",
    headers: { "accept-encoding": coding },
  });
  if (res.status === 404) return null;
  // A HEAD reply has no body, so the status text stands in for the S3 Code.
  if (!res.ok) throw providerError(ctx, res.status, "", res.statusText);
  return res;
}

/**
 * What the store holds at `key`, as stored. Asked for `identity` first. A
 * store that decompresses an object stored gzipped for a client that won't
 * take gzip (GCS's decompressive transcoding) can't be measured that way,
 * so an unmeasured reply gets a second HEAD that takes gzip: the stored
 * bytes' length and strong ETag. That reply is used only if it measures and
 * is the same object (`sameStored`); neither reply is used otherwise.
 */
export async function head(
  ctx: AdapterContext,
  key: string,
): Promise<ObjectMeta | null> {
  let res = await headAs(ctx, key, "identity");
  if (res === null) return null;
  let why = unmeasured(res.headers);
  if (why !== null) {
    const first = res.headers;
    res = await headAs(ctx, key, "gzip");
    if (res === null) return null;
    why = unmeasured(res.headers);
    if (why === null && !sameStored(first, res.headers)) {
      why = `the reply that takes gzip (ETag ${res.headers.get("etag")}) isn't vouched for by the identity reply (ETag ${first.get("etag") ?? "none"})`;
    }
  }
  // Never a size of 0 or a weak ETag taken as the object's: the error has no
  // HTTP status, so it is retried like a network failure.
  if (why !== null) {
    throw new ObjectsError(
      "PROVIDER",
      `HEAD can't measure the object: ${why} (HTTP ${res.status})`,
      undefined,
      { providerCode: "UnmeasuredReply" },
    );
  }
  const contentType = res.headers.get("content-type");
  const lastModified = res.headers.get("last-modified");
  return {
    size: Number(res.headers.get("content-length")),
    // `unmeasured` refused a reply without one.
    etag: res.headers.get("etag") as string,
    ...(contentType === null ? {} : { contentType }),
    lastModified: lastModified === null ? 0 : Date.parse(lastModified),
  };
}

/** The reply with its body unread (a stream): bytes are never buffered here. */
export async function get(
  ctx: AdapterContext,
  key: string,
  o?: { range?: [number, number]; ifMatch?: string },
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (o?.range) headers.range = `bytes=${o.range[0]}-${o.range[1]}`;
  if (o?.ifMatch !== undefined) headers["if-match"] = o.ifMatch;
  const res = await send(ctx, objectUrl(targetOf(ctx), key), {
    method: "GET",
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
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
  return {
    etag: requireEtag(res.headers.get("etag"), "PutObject", res.status),
  };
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
 * `POST ?delete` in batches of 1000, with `x-amz-checksum-sha256` (and
 * `x-amz-sdk-checksum-algorithm: SHA256`) in place of `Content-MD5` (no MD5 in
 * WebCrypto; the spike found both MinIO and MaxIO accept it). Stores without
 * batch delete get one `DELETE` per key; a provider refusal of one key lands
 * in `failed`, anything else (a network failure) is thrown.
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
        if (!(e instanceof ObjectsError) || e.data.code !== "PROVIDER") throw e;
        failed.push({ key, code: e.data.providerCode ?? "Error" });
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
        "x-amz-sdk-checksum-algorithm": "SHA256",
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
  o?: {
    contentType?: string;
    cacheControl?: string;
    contentDisposition?: string;
    fromTarget?: S3Target;
    ifMatch?: string;
  },
): Promise<{ etag: string }> {
  const t = targetOf(ctx);
  if (o?.fromTarget && o.fromTarget.endpoint !== t.endpoint) {
    throw new Error(
      `copy: a server-side copy needs the source on the same endpoint (${o.fromTarget.endpoint} is not ${t.endpoint})`,
    );
  }
  if (
    (o?.cacheControl !== undefined || o?.contentDisposition !== undefined) &&
    o.contentType === undefined
  ) {
    throw new Error(
      "copy: cacheControl and contentDisposition need contentType too (a metadata REPLACE resets the type)",
    );
  }
  const headers: Record<string, string> = {
    "x-amz-copy-source": copySource(o?.fromTarget?.bucket ?? t.bucket, fromKey),
  };
  if (o?.ifMatch !== undefined) {
    headers["x-amz-copy-source-if-match"] = o.ifMatch;
  }
  if (o?.contentType !== undefined) {
    headers["x-amz-metadata-directive"] = "REPLACE";
    Object.assign(
      headers,
      writeHeaders({
        contentType: o.contentType,
        ...(o.cacheControl === undefined
          ? {}
          : { cacheControl: o.cacheControl }),
        ...(o.contentDisposition === undefined
          ? {}
          : { contentDisposition: o.contentDisposition }),
      }),
    );
  }
  const res = await send(ctx, objectUrl(t, toKey), { method: "PUT", headers });
  const body = await okXml(ctx, res);
  return { etag: requireEtag(xmlText(body, "ETag"), "CopyObject", res.status) };
}
