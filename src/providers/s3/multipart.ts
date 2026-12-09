import type { Capabilities } from "../../shared/types.js";
import { xmlText } from "../../shared/xml.js";
import type { AdapterContext, SignOptions, WriteHeaders } from "../types.js";
import { assertOk, okXml, providerError, requireEtag } from "./errors.js";
import { checkTtl, copySource, escapeXml, writeHeaders } from "./http.js";
import { presign, send, targetOf } from "./sign.js";
import { objectUrl } from "./target.js";

const partQuery = (uploadId: string, partNumber: number) => ({
  partNumber: String(partNumber),
  uploadId,
});

/** A presigned `PUT` for one part; the uploader sends the bytes and keeps the reply's `ETag`. */
export async function presignPart(
  caps: Capabilities,
  ctx: AdapterContext,
  key: string,
  uploadId: string,
  partNumber: number,
  o: SignOptions,
): Promise<string> {
  checkTtl(caps, o.ttl);
  const t = targetOf(ctx);
  return presign(
    t,
    "PUT",
    objectUrl(t, key, partQuery(uploadId, partNumber)),
    o,
  );
}

/** `POST ?uploads` with the object's write headers; returns the `UploadId`. */
export async function createMultipart(
  ctx: AdapterContext,
  key: string,
  o: WriteHeaders,
): Promise<string> {
  const res = await send(ctx, objectUrl(targetOf(ctx), key, { uploads: "" }), {
    method: "POST",
    headers: writeHeaders(o),
  });
  const body = await okXml(ctx, res);
  const uploadId = xmlText(body, "UploadId");
  if (!uploadId)
    throw new Error("CreateMultipartUpload replied without an UploadId");
  return uploadId;
}

/** Streams one part (`duplex: "half"`, the caller's length); returns its `ETag`. */
export async function uploadPart(
  ctx: AdapterContext,
  key: string,
  uploadId: string,
  partNumber: number,
  body: ReadableStream,
  contentLength: number,
): Promise<string> {
  const url = objectUrl(targetOf(ctx), key, partQuery(uploadId, partNumber));
  const res = await send(ctx, url, {
    method: "PUT",
    headers: { "content-length": String(contentLength) },
    body,
  });
  await assertOk(ctx, res);
  return requireEtag(res.headers.get("etag"), "UploadPart", res.status);
}

/** One part copied server-side from `fromKey`'s inclusive byte `range`, in the same bucket. */
export async function uploadPartCopy(
  ctx: AdapterContext,
  key: string,
  uploadId: string,
  partNumber: number,
  fromKey: string,
  range: [number, number],
): Promise<string> {
  const t = targetOf(ctx);
  const res = await send(
    ctx,
    objectUrl(t, key, partQuery(uploadId, partNumber)),
    {
      method: "PUT",
      headers: {
        "x-amz-copy-source": copySource(t.bucket, fromKey),
        "x-amz-copy-source-range": `bytes=${range[0]}-${range[1]}`,
      },
    },
  );
  const body = await okXml(ctx, res);
  return requireEtag(xmlText(body, "ETag"), "UploadPartCopy", res.status);
}

/** `POST ?uploadId` with the parts in order. S3 may answer 200 with an `<Error>` body: a failure. */
export async function completeMultipart(
  ctx: AdapterContext,
  key: string,
  uploadId: string,
  parts: { partNumber: number; etag: string }[],
): Promise<{ etag: string }> {
  const body = `<CompleteMultipartUpload>${[...parts]
    .sort((a, b) => a.partNumber - b.partNumber)
    .map(
      (p) =>
        `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`,
    )
    .join("")}</CompleteMultipartUpload>`;
  const res = await send(ctx, objectUrl(targetOf(ctx), key, { uploadId }), {
    method: "POST",
    headers: { "content-type": "application/xml" },
    body,
  });
  const reply = await okXml(ctx, res);
  return {
    etag: requireEtag(
      xmlText(reply, "ETag"),
      "CompleteMultipartUpload",
      res.status,
    ),
  };
}

/** `DELETE ?uploadId`; an upload already gone (404 `NoSuchUpload`) counts as aborted. */
export async function abortMultipart(
  ctx: AdapterContext,
  key: string,
  uploadId: string,
): Promise<void> {
  const res = await send(ctx, objectUrl(targetOf(ctx), key, { uploadId }), {
    method: "DELETE",
  });
  if (res.ok) return;
  const body = await res.text();
  if (res.status === 404 && xmlText(body, "Code") === "NoSuchUpload") return;
  throw providerError(ctx, res.status, body, res.statusText);
}
