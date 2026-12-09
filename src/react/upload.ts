import { useCallback, useEffect, useRef, useState } from "react";
import type { UploadTarget } from "../shared/types.js";

export type UploadResult = {
  parts?: { partNumber: number; etag: string }[];
  storageId?: string;
};

export type UploadOptions = {
  /** Called with the bytes sent so far and the total, across all parts. */
  onProgress?: (sent: number, total: number) => void;
  signal?: AbortSignal;
  /** Parallel part uploads for multipart targets. Default 4. */
  concurrency?: number;
  /** XHR factory, for tests. */
  xhr?: () => XMLHttpRequest;
};

type Reply = {
  status: number;
  text: string;
  header(name: string): string | null;
};

function abortError(): Error {
  // A plain Error (not DOMException) so `instanceof Error` holds in every realm.
  const e = new Error("The upload was aborted.");
  e.name = "AbortError";
  return e;
}

/** One XHR round trip. Rejects on network failure or abort; never on HTTP status. */
function send(
  make: () => XMLHttpRequest,
  method: string,
  url: string,
  headers: Record<string, string>,
  body: Blob,
  onBytes: (loaded: number) => void,
  signal?: AbortSignal,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const xhr = make();
    const onAbort = () => xhr.abort();
    const done = () => signal?.removeEventListener("abort", onAbort);
    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers)) {
      xhr.setRequestHeader(name, value);
    }
    xhr.upload.onprogress = (e) => onBytes(e.loaded);
    xhr.onload = () => {
      done();
      resolve({
        status: xhr.status,
        text: xhr.responseText,
        header: (n) => xhr.getResponseHeader(n),
      });
    };
    xhr.onerror = () => {
      done();
      reject(new Error("Network error while uploading."));
    };
    xhr.onabort = () => {
      done();
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      xhr.send(body);
    } catch (e) {
      done();
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

function httpError(what: string, r: Reply): Error {
  if (r.status === 403 && /Request has expired/i.test(r.text)) {
    return new Error(
      `${what} failed: the signed upload URL expired before the bytes were sent. Raise uploadTtl (default 15 minutes) for large or slow uploads.`,
    );
  }
  return new Error(`${what} failed with HTTP ${r.status}.`);
}

const ok = (s: number) => s >= 200 && s < 300;

async function putSingle(
  target: Extract<UploadTarget, { kind: "put" }>,
  file: Blob,
  make: () => XMLHttpRequest,
  report: (n: number) => void,
  signal?: AbortSignal,
): Promise<UploadResult> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(target.headers)) {
    if (name.toLowerCase() === "content-length") {
      // The browser forbids setting it and derives it from the Blob; it must match the signed size.
      if (file.size !== Number(value)) {
        throw new Error(
          `The file is ${file.size} bytes but the upload was signed for ${value} bytes.`,
        );
      }
      continue;
    }
    headers[name] = value;
  }
  const r = await send(make, "PUT", target.url, headers, file, report, signal);
  // 412: if-none-match found an object already there: a retried PUT that
  // landed, or (on a fresh app key) bytes nobody registered that were
  // already at the key. Either way `complete` verifies what is there.
  if (!ok(r.status) && r.status !== 412) throw httpError("Upload", r);
  report(file.size);
  return {};
}

async function putParts(
  target: Extract<UploadTarget, { kind: "multipart" }>,
  file: Blob,
  make: () => XMLHttpRequest,
  report: (partIndex: number, n: number) => void,
  concurrency: number,
  signal?: AbortSignal,
): Promise<UploadResult> {
  const etags: { partNumber: number; etag: string }[] = new Array(
    target.parts.length,
  );
  // Aborts the siblings of a failed part, without touching the caller's signal.
  const inner = new AbortController();
  const onOuter = () => inner.abort();
  signal?.addEventListener("abort", onOuter, { once: true });
  if (signal?.aborted) inner.abort();
  let next = 0;
  const worker = async () => {
    while (next < target.parts.length && !inner.signal.aborted) {
      const i = next++;
      const part = target.parts[i];
      const start = (part.partNumber - 1) * target.partSize;
      const body = file.slice(start, start + target.partSize);
      const r = await send(
        make,
        "PUT",
        part.url,
        {},
        body,
        (n) => report(i, n),
        inner.signal,
      );
      if (!ok(r.status)) throw httpError(`Part ${part.partNumber}`, r);
      const etag = r.header("ETag");
      if (!etag) {
        throw new Error(
          "The part uploaded but its ETag is unreadable: the bucket's CORS rules must expose ETag (ExposeHeaders: ETag).",
        );
      }
      report(i, body.size);
      etags[i] = { partNumber: part.partNumber, etag };
    }
  };
  try {
    await Promise.all(
      Array.from(
        { length: Math.max(1, Math.min(concurrency, target.parts.length)) },
        async () => {
          try {
            await worker();
          } catch (e) {
            inner.abort();
            throw e;
          }
        },
      ),
    );
  } finally {
    signal?.removeEventListener("abort", onOuter);
  }
  if (signal?.aborted) throw abortError();
  return { parts: etags };
}

async function postConvex(
  target: Extract<UploadTarget, { kind: "convex" }>,
  file: Blob,
  make: () => XMLHttpRequest,
  report: (n: number) => void,
  signal?: AbortSignal,
): Promise<UploadResult> {
  const r = await send(
    make,
    "POST",
    target.url,
    { "content-type": file.type || "application/octet-stream" },
    file,
    report,
    signal,
  );
  if (!ok(r.status)) throw httpError("Upload", r);
  let storageId: unknown;
  try {
    storageId = (JSON.parse(r.text) as { storageId?: unknown }).storageId;
  } catch {
    // fall through to the check below
  }
  if (typeof storageId !== "string") {
    throw new Error("Convex storage did not return a storageId.");
  }
  return { storageId };
}

/**
 * Sends `file` to an upload target with XHR (for progress) and returns what
 * `complete` needs. A single PUT answered 412 counts as sent: the link was
 * signed `If-None-Match: *` and found an object at the key. Usually that is
 * a retried PUT whose first attempt landed; on a fresh app-chosen key it can
 * also mean bytes nobody registered (an earlier system's) were already
 * there, and this file was not written. Verification on `complete` then
 * checks those bytes against the declared type and `maxSize`, and fails the
 * upload if they don't fit.
 */
export async function uploadTo(
  target: UploadTarget,
  file: Blob,
  o: UploadOptions = {},
): Promise<UploadResult> {
  const make = o.xhr ?? (() => new XMLHttpRequest());
  const total = file.size;
  const sentBy: number[] = [];
  const report = (slot: number, n: number) => {
    sentBy[slot] = n;
    o.onProgress?.(
      sentBy.reduce((a, b) => a + (b ?? 0), 0),
      total,
    );
  };
  switch (target.kind) {
    case "put":
      return putSingle(target, file, make, (n) => report(0, n), o.signal);
    case "convex":
      return postConvex(target, file, make, (n) => report(0, n), o.signal);
    case "multipart":
      return putParts(target, file, make, report, o.concurrency ?? 4, o.signal);
  }
}

export type UploadState =
  | "idle"
  | "uploading"
  | "completing"
  | "done"
  | "error";

/**
 * Headless upload hook. `create` and `complete` are your own Convex mutations
 * (authorisation lives there). `progress` is 0 to 100. The file goes up with
 * `uploadTo`, so a single PUT answered 412 counts as sent and `complete`
 * verifies whatever is at the key (see `uploadTo`).
 */
export function useUpload(h: {
  create: (file: File) => Promise<{ id: string; target: UploadTarget }>;
  complete: (args: {
    id: string;
    parts?: { partNumber: number; etag: string }[];
    storageId?: string;
  }) => Promise<unknown>;
}) {
  const [state, setState] = useState<UploadState>("idle");
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<Error | undefined>();
  const ctl = useRef<AbortController | null>(null);
  const handlers = useRef(h);
  handlers.current = h;

  const upload = useCallback(async (file: File): Promise<string> => {
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    setState("uploading");
    setProgress(0);
    setError(undefined);
    try {
      const { id, target } = await handlers.current.create(file);
      if (c.signal.aborted) throw abortError();
      const sent = await uploadTo(target, file, {
        signal: c.signal,
        onProgress: (s, t) =>
          ctl.current === c && setProgress(t === 0 ? 100 : (s / t) * 100),
      });
      if (ctl.current !== c) throw abortError();
      setState("completing");
      await handlers.current.complete({ id, ...sent });
      if (ctl.current === c) {
        setProgress(100);
        setState("done");
      }
      return id;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      // A newer upload owns the state now; just report this one's outcome.
      if (ctl.current !== c) throw err;
      setError(err);
      setState("error");
      throw err;
    }
  }, []);

  const abort = useCallback(() => ctl.current?.abort(), []);
  useEffect(() => () => ctl.current?.abort(), []);

  return { upload, progress, state, error, abort };
}

/**
 * The start of the current `ms` bucket, re-rendering exactly at each boundary.
 * Pass it as `at` to a subscribed download-link query: subscriptions do not
 * re-run on their own, so a long-open page needs a ticking argument.
 */
export function useTimeBucket(ms = 300_000): number {
  const bucket = () => Math.floor(Date.now() / ms) * ms;
  const [value, setValue] = useState(bucket);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      const now = Date.now();
      const current = Math.floor(now / ms) * ms;
      setValue(current);
      timer = setTimeout(arm, current + ms - now);
    };
    arm();
    return () => clearTimeout(timer);
  }, [ms]);
  return value;
}
