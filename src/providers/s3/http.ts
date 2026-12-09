import type { Capabilities } from "../../shared/types.js";
import type { WriteHeaders } from "../types.js";
import { capabilityError } from "./errors.js";
import { objectUrl, type S3Target } from "./target.js";

/**
 * RFC 3986 percent-encoding: `encodeURIComponent` plus `! ' ( ) *`. It is
 * SigV4's canonical query encoding, and every output is also a valid RFC 5987
 * `value-chars` (for `filename*`).
 */
export const encodeRfc3986 = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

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

/** Throws `CAPABILITY storedHeaders` when a store that drops them is asked to keep `cacheControl` or `contentDisposition`. */
export function checkStoredHeaders(caps: Capabilities, o?: WriteHeaders): void {
  if (caps.storedHeaders) return;
  if (o?.cacheControl !== undefined || o?.contentDisposition !== undefined) {
    throw capabilityError(
      "storedHeaders",
      "keeping Cache-Control or Content-Disposition on an object",
    );
  }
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

const XML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

export const escapeXml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => XML_ESCAPES[c] as string);

/** `x-amz-copy-source`: `/<bucket>/<key>`, each segment percent-encoded. */
export function copySource(bucket: string, key: string): string {
  return `/${encodeURIComponent(bucket)}/${key.split("/").map(encodeURIComponent).join("/")}`;
}
