import { scrub } from "../../shared/scrub.js";
import { ObjectsError } from "../../shared/types.js";
import { xmlText } from "../../shared/xml.js";
import type { AdapterContext } from "../types.js";

/** Every credential string a provider might echo back in an error. */
function secretsOf(ctx: AdapterContext): string[] {
  const c = ctx.target?.credentials;
  if (!c) return [];
  return [c.accessKeyId, c.secretAccessKey, c.sessionToken].filter(
    (s): s is string => typeof s === "string" && s !== "",
  );
}

/**
 * `PROVIDER` with the S3 `Code` as `data.providerCode`, the HTTP status as
 * `data.status`, and the message `"<Code> (HTTP <status>): <Message>"`,
 * scrubbed of every credential.
 */
export function providerError(
  ctx: AdapterContext,
  status: number,
  body: string,
  statusText = "",
): ObjectsError {
  const secrets = secretsOf(ctx);
  const code = scrub(xmlText(body, "Code") ?? (statusText || "Error"), secrets);
  const message = xmlText(body, "Message") ?? "";
  const text = `${code} (HTTP ${status})${message ? `: ${message}` : ""}`;
  return new ObjectsError("PROVIDER", scrub(text, secrets), undefined, {
    providerCode: code,
    status,
  });
}

/** The ETag a successful write must carry; a reply without one is a `PROVIDER` failure, not `""`. */
export function requireEtag(
  etag: string | null | undefined,
  operation: string,
  status: number,
): string {
  if (etag) return etag;
  throw new ObjectsError(
    "PROVIDER",
    `${operation} (HTTP ${status}) replied without an ETag`,
    undefined,
    { status },
  );
}

/** Throws `PROVIDER` unless the reply is 2xx; the error body is small, so it is read. */
export async function assertOk(
  ctx: AdapterContext,
  res: Response,
): Promise<void> {
  if (res.ok) return;
  throw providerError(ctx, res.status, await res.text(), res.statusText);
}

/** A reply whose root element is `<Error>`: S3 can send one with HTTP 200 (complete, copy). */
export function isErrorDocument(xml: string): boolean {
  return /^\s*(?:<\?xml[^>]*\?>\s*)?<Error[\s>]/.test(xml);
}

/** The body of a 2xx reply, throwing `PROVIDER` for a non-2xx or a 200 carrying `<Error>`. */
export async function okXml(
  ctx: AdapterContext,
  res: Response,
): Promise<string> {
  const body = await res.text();
  if (!res.ok || isErrorDocument(body)) {
    throw providerError(ctx, res.status, body, res.statusText);
  }
  return body;
}

export function capabilityError(
  capability: string,
  what: string,
): ObjectsError {
  return new ObjectsError(
    "CAPABILITY",
    `${what} is not supported by this store (${capability})`,
    capability,
  );
}
