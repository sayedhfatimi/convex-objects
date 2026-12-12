import { capabilityError } from "../../providers/s3/errors.js";
import type {
  AdapterContext,
  ObjectMeta,
  WriteHeaders,
} from "../../providers/types.js";
import { scrub } from "../../shared/scrub.js";
import { ObjectsError } from "../../shared/types.js";
import type { NamedStore } from "../config.js";
import { scrubError } from "../credentials.js";
import { abortUpload, partPlan } from "../uploadChecks.js";
import { guardedFetch, hopSecrets, type UrlPolicy } from "./urlGuard.js";

/**
 * The transfer engine: how one object's bytes get from a source store to a
 * destination store, one pool step at a time, never held in memory (bodies
 * stream with `content-length` and `duplex: "half"`; the default runtime's
 * 64 MB action memory is a hard wall, signing spike). Convex storage works
 * on either side: as a source it is read by (ranged) GETs of its serving
 * URL, as a destination it takes one streamed POST to an upload URL. On a
 * self-hosted backend both URLs carry `CONVEX_CLOUD_ORIGIN`, which must be
 * reachable from inside the backend for such a copy to work.
 */

const GiB = 1024 * 1024 * 1024;

/** The largest object one server-side `CopyObject` copies (S3's limit). */
export const MAX_SERVER_COPY = 5 * GiB;

/** A store as a transfer side: resolved from its config, with the call's adapter context. */
export type Side = NamedStore & { actx: AdapterContext };

/**
 * How an item's bytes move:
 * - `server`: one server-side copy (same provider, endpoint and access key);
 * - `partCopy`: a multipart upload of server-side part copies (same, past 5 GiB);
 * - `stream`: one action streams the source's GET into one PUT (or a Convex upload);
 * - `multipart`: a multipart upload, one streamed ranged part per pool step.
 */
export type Method = "server" | "partCopy" | "stream" | "multipart";

/**
 * Whether both sides are the same provider account: S3 stores at one
 * endpoint signed with one access key id, so the destination can read the
 * source itself. Compared on the credentials of this call, never stored.
 */
export function sameProvider(src: Side, dst: Side): boolean {
  const a = src.actx.target;
  const b = dst.actx.target;
  return (
    a !== undefined &&
    b !== undefined &&
    a.endpoint === b.endpoint &&
    a.credentials.accessKeyId === b.credentials.accessKeyId
  );
}

/**
 * The method for an object of `size` bytes. Same provider: a server-side
 * copy up to 5 GiB, part copies above it (where the destination has
 * `uploadPartCopy`). Otherwise the bytes stream: in one PUT up to the
 * destination's `streamCopyMax` (capped by its single-PUT limit), else
 * multipart. A destination without multipart (Convex storage) takes one
 * streamed write up to its single-upload limit, and throws `CAPABILITY`
 * past it.
 */
export function chooseMethod(
  src: Side,
  dst: Side,
  size: number,
  /** What the refusal names: a copy keeps 0.2.1's text. */
  kind: "copy" | "move",
): Method {
  const caps = dst.caps;
  if (caps.serverSideCopy && sameProvider(src, dst)) {
    if (size <= MAX_SERVER_COPY) return "server";
    if (caps.uploadPartCopy && caps.multipart !== false) return "partCopy";
  }
  const single =
    caps.multipart === false
      ? caps.maxSinglePut
      : Math.min(dst.config.streamCopyMax, caps.maxSinglePut);
  if (size <= single) return "stream";
  if (caps.multipart !== false) return "multipart";
  throw capabilityError(
    "multipart",
    `${kind === "move" ? "moving" : "copying"} ${size} bytes into store "${dst.name}" (over its single-upload limit of ${caps.maxSinglePut})`,
  );
}

/** One object to transfer. */
export type CopyItem = {
  fromKey: string;
  /** The destination key; absent for a Convex destination (Convex chooses it). */
  toKey?: string;
  size: number;
  /** The destination's write headers (stream, multipart); no type for a type-less copy (the provider's default). */
  headers: WriteHeaders;
  /**
   * A server-side copy's metadata `REPLACE`: the object's type and own
   * disposition with the destination store's `cacheControl`, exactly what
   * the register says the copy is. Empty for a type-less copy, whose
   * metadata is copied as it is (no `REPLACE`).
   */
  copyHeaders: WriteHeaders;
  /**
   * The source's etag as the item began (S3 sources): every read is
   * conditional on it, so a source overwritten mid-copy fails the copy
   * (412) instead of stitching two versions together.
   */
  ifMatch?: string;
  /** Whether the item is a move's, which its refusals name (a copy's read as in 0.2.1). */
  kind: "copy" | "move";
};

/** What earlier steps of the item did, as saved on its job item. */
export type CopyProgress = {
  method?: Method;
  partSize?: number;
  uploadId?: string;
  nextPart?: number;
  etags: string[];
};

/** How a step saves its progress; each returns `false` once the item no longer wants it. */
export type CopyHooks = {
  /** The first step chose how the item moves; later steps continue the same way. */
  chose(method: Method, partSize: number | undefined): Promise<boolean>;
  /** The destination's multipart upload was created. */
  started(uploadId: string): Promise<boolean>;
  /** Part `partNumber` landed; unless it is the `last`, the next step is queued. */
  part(
    partNumber: number,
    etag: string,
    bytes: number,
    last: boolean,
  ): Promise<boolean>;
  /** A Convex destination chose the key the bytes were written to. */
  written(key: string): Promise<boolean>;
};

/**
 * Where a step left the item: `continue` (a part landed, the next step is
 * queued; or the item stopped wanting it), or `written` with the
 * destination key and what a HEAD found there, for the caller to verify.
 */
export type StepOutcome =
  | { kind: "continue" }
  | { kind: "written"; key: string; meta: ObjectMeta | null };

const emptyStream = () =>
  new ReadableStream({
    start(c) {
      c.close();
    },
  });

/** The body of a source GET, checked to be the length the register expects. */
function bodyOf(res: Response, length: number): ReadableStream {
  const declared = res.headers.get("content-length");
  if (declared !== null && Number(declared) !== length) {
    throw new ObjectsError(
      "PROVIDER",
      `the source answered ${declared} bytes, ${length} expected`,
    );
  }
  return res.body ?? emptyStream();
}

/**
 * Runs a read of the source that is conditional on its etag: a 412 means
 * the source is another version now, which no retry fixes.
 */
async function fromSource<T>(
  kind: "copy" | "move",
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (e) {
    if (scrubError(e, []).data.status !== 412) throw e;
    throw new ObjectsError(
      "PROVIDER",
      `the source changed during the ${kind}`,
      undefined,
      { providerCode: "PreconditionFailed", status: 412 },
    );
  }
}

/**
 * Runs one step of an item's transfer from `src` to `dst` (`streamCopy`).
 * The first step chooses the method (`chooseMethod`); a single-step method
 * writes the whole object, a multipart one sends the next part (starting
 * the upload first if need be) and saves it, so a failed step resumes at the
 * part it failed on with every earlier part kept. Once every part is sent
 * the upload is joined. Either way it ends with a HEAD of the destination.
 * Provider errors throw (unscrubbed: the caller scrubs them).
 */
export async function streamCopy(
  src: Side,
  dst: Side,
  item: CopyItem,
  progress: CopyProgress,
  hooks: CopyHooks,
): Promise<StepOutcome> {
  let { method, partSize } = progress;
  if (method === undefined) {
    method = chooseMethod(src, dst, item.size, item.kind);
    partSize =
      method === "multipart" || method === "partCopy"
        ? partPlan(dst, item.size).partSize
        : undefined;
    if (!(await hooks.chose(method, partSize))) return { kind: "continue" };
  }
  const written = async (key: string): Promise<StepOutcome> => ({
    kind: "written",
    key,
    meta: await dst.adapter.head(dst.actx, key),
  });
  const ifMatch = item.ifMatch === undefined ? {} : { ifMatch: item.ifMatch };
  const toKey = (): string => {
    if (item.toKey === undefined) {
      throw new Error(`store "${dst.name}": a ${method} copy needs a key`);
    }
    return item.toKey;
  };

  if (method === "server") {
    const key = toKey();
    await fromSource(item.kind, () =>
      dst.adapter.copy(dst.actx, item.fromKey, key, {
        ...(src.actx.target === undefined
          ? {}
          : { fromTarget: src.actx.target }),
        ...item.copyHeaders,
        ...ifMatch,
      }),
    );
    return written(key);
  }

  if (method === "stream") {
    const res = await fromSource(item.kind, () =>
      src.adapter.get(src.actx, item.fromKey, ifMatch),
    );
    const { etag } = await dst.adapter.put(
      dst.actx,
      item.toKey ?? "",
      bodyOf(res, item.size),
      { ...item.headers, contentLength: item.size },
    );
    // A Convex write allocates the key: its storage id comes back as the etag.
    if (item.toKey !== undefined) return written(item.toKey);
    if (!(await hooks.written(etag))) {
      await dst.adapter.delete(dst.actx, etag);
      return { kind: "continue" };
    }
    return written(etag);
  }

  // multipart or partCopy
  const key = toKey();
  const size = partSize ?? partPlan(dst, item.size).partSize;
  const count = Math.max(1, Math.ceil(item.size / size));
  let uploadId = progress.uploadId;
  if (uploadId === undefined) {
    uploadId = await dst.adapter.createMultipart(dst.actx, key, item.headers);
    if (!(await hooks.started(uploadId))) {
      await abortUpload(dst.adapter, dst.actx, key, uploadId, []);
      return { kind: "continue" };
    }
  }
  const etags = [...progress.etags];
  const n = progress.nextPart ?? 1;
  if (n <= count) {
    const from = (n - 1) * size;
    const to = Math.min(n * size, item.size) - 1;
    const length = Math.max(0, to - from + 1);
    let etag: string;
    if (method === "partCopy") {
      etag = await fromSource(item.kind, () =>
        dst.adapter.uploadPartCopy(
          dst.actx,
          key,
          uploadId,
          n,
          item.fromKey,
          [from, to],
          {
            ...(src.actx.target === undefined
              ? {}
              : { fromTarget: src.actx.target }),
            ...ifMatch,
          },
        ),
      );
    } else {
      const body =
        length === 0
          ? emptyStream()
          : bodyOf(
              await fromSource(item.kind, () =>
                src.adapter.get(src.actx, item.fromKey, {
                  range: [from, to],
                  ...ifMatch,
                }),
              ),
              length,
            );
      etag = await dst.adapter.uploadPart(
        dst.actx,
        key,
        uploadId,
        n,
        body,
        length,
      );
    }
    const last = n === count;
    if (!(await hooks.part(n, etag, length, last)) || !last) {
      return { kind: "continue" };
    }
    etags.push(etag);
  }
  const parts = etags.map((etag, i) => ({ partNumber: i + 1, etag }));
  try {
    await dst.adapter.completeMultipart(dst.actx, key, uploadId, parts);
  } catch (e) {
    // A join whose result was lost (a retried step): the upload is gone,
    // and the object of the expected size at the key shows it joined.
    if (scrubError(e, []).data.providerCode !== "NoSuchUpload") throw e;
    const meta = await dst.adapter.head(dst.actx, key);
    if (meta?.size !== item.size) throw e;
    return { kind: "written", key, meta };
  }
  return written(key);
}

/** The strings a URL and its headers may leak into an error: the URL's (`hopSecrets`) and every header value. */
export function urlSecrets(
  url: string,
  headers: Record<string, string> = {},
): string[] {
  return [...hopSecrets(url), ...Object.values(headers)];
}

/** A URL's failure, without the URL (it may be a signed capability); the guard's own as they are. */
function urlError(method: string, e: unknown, secrets: string[]): ObjectsError {
  // The guard's own errors are already scrubbed of every hop's URL.
  if (e instanceof ObjectsError) return e;
  const why = e instanceof Error ? e.message : String(e);
  return new ObjectsError(
    "PROVIDER",
    scrub(`the URL could not be reached on ${method}: ${why}`, secrets),
  );
}

function urlStatus(method: string, status: number): ObjectsError {
  return new ObjectsError(
    "PROVIDER",
    `the URL answered HTTP ${status} on ${method}`,
    undefined,
    { status },
  );
}

/**
 * Streams `size` bytes to an app-passed URL (one someone else signed), in
 * one PUT with the caller's headers plus `content-length` (`copyToUrl`),
 * through the SSRF guard (`guardedFetch`), never following a redirect.
 * `open` opens the body. A single URL can't resume, so the transfer is
 * bounded by one action's run time.
 */
export async function putToUrl(
  url: string,
  headers: Record<string, string>,
  open: () => Promise<ReadableStream>,
  size: number,
  policy: UrlPolicy,
): Promise<void> {
  const secrets = urlSecrets(url, headers);
  let res: Response;
  try {
    ({ response: res } = await guardedFetch(
      url,
      async () =>
        ({
          method: "PUT",
          headers: { ...headers, "content-length": String(size) },
          body: await open(),
          duplex: "half",
        }) as RequestInit,
      policy,
      { method: "PUT", follow: false },
    ));
  } catch (e) {
    throw urlError("PUT", e, secrets);
  }
  await res.body?.cancel();
  if (!res.ok) throw urlStatus("PUT", res.status);
}

/**
 * An app-passed URL's body as a stream, with its length (`restoreFromUrl`,
 * `createFromUrl`), through the SSRF guard (`guardedFetch`). A reply
 * without `content-length` can't be streamed into a store (every write
 * declares its length): `source has no length`.
 */
export async function getFromUrl(
  url: string,
  policy: UrlPolicy,
): Promise<{
  body: ReadableStream;
  size: number;
  contentType?: string;
  /** Every hop's URL strings: an error reading `body` is scrubbed of them too. */
  secrets: string[];
}> {
  let secrets = urlSecrets(url);
  let res: Response;
  try {
    // No header of the app's on any hop: a redirect can't carry one away.
    ({ response: res, secrets } = await guardedFetch(
      url,
      () => ({ method: "GET" }),
      policy,
      { method: "GET", follow: true },
    ));
  } catch (e) {
    throw urlError("GET", e, secrets);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw urlStatus("GET", res.status);
  }
  const length = res.headers.get("content-length");
  const size = length === null ? Number.NaN : Number(length);
  if (!Number.isInteger(size) || size < 0) {
    await res.body?.cancel();
    throw new ObjectsError("PROVIDER", "source has no length", undefined, {
      providerCode: "NoLength",
      status: 411,
    });
  }
  const contentType = res.headers.get("content-type");
  return {
    body: res.body ?? emptyStream(),
    size,
    secrets,
    ...(contentType === null ? {} : { contentType }),
  };
}
