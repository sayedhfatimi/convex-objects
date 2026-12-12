import { compareUtf8 } from "../shared/keys.js";
import { type Capabilities, ObjectsError } from "../shared/types.js";
import { FULL_CAPABILITIES } from "./presets.js";
import { checkStoredHeaders } from "./s3/http.js";
import type {
  AdapterContext,
  CorsRule,
  ObjectAdapter,
  PutBody,
} from "./types.js";

export type FakeObject = {
  body: Uint8Array;
  /** The size `head` reports, and a ranged `get` is checked against, in place of `body.length`: stands in for an object too big to hold. */
  size?: number;
  etag: string;
  contentType?: string;
  cacheControl?: string;
  contentDisposition?: string;
  lastModified: number;
};

export type FakeUpload = {
  key: string;
  parts: Map<number, Uint8Array>;
  headers: Partial<FakeObject>;
};

async function bytesOf(body: PutBody): Promise<Uint8Array> {
  if (typeof body === "string") return new TextEncoder().encode(body);
  // A copy, as a provider keeps: the caller may reuse its buffer.
  if (body instanceof Uint8Array) return body.slice();
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/** FNV-1a: a deterministic stand-in for an ETag. */
function hashOf(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (const b of bytes) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

/** A single write's (or a part's) ETag: never multipart-style. */
const etagOf = (bytes: Uint8Array) => `"${hashOf(bytes)}.${bytes.length}"`;

const fakeUrl = (
  kind: string,
  key: string,
  q: Record<string, string | number>,
) =>
  `fake://${kind}/${key.split("/").map(encodeURIComponent).join("/")}?${Object.entries(
    q,
  )
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&")}`;

/**
 * An in-memory adapter for component tests. Its `capabilities` option drives
 * what it refuses, as a real adapter would: `responseOverrides`,
 * `expiringLinks` and `storedHeaders` (`Cache-Control`/`Content-Disposition`
 * on presigned PUTs, writes, copies and multipart starts); and which upload
 * conditions a presigned PUT returns (`signedContentLength`, `conditionalPut`).
 */
/** The adapter methods whose calls `fail` can script. */
export type FakeMethod = {
  [K in keyof ObjectAdapter]-?: NonNullable<ObjectAdapter[K]> extends (
    ...args: never[]
  ) => unknown
    ? K
    : never;
}[keyof ObjectAdapter];

export function createFakeAdapter(opts?: {
  capabilities?: Partial<Capabilities>;
}): ObjectAdapter & {
  objects: Map<string, FakeObject>;
  /** Open multipart uploads by upload id. */
  uploads: Map<string, FakeUpload>;
  /** The next `times` calls of `method` throw `error`. */
  fail(method: FakeMethod, times: number, error: ObjectsError): void;
  /** The rules `getCors` answers (`null`: the bucket has none; the default). */
  setCors(rules: CorsRule[] | null): void;
  /** The `Date` (ms since the epoch) every reply reports to `ctx.onReply`; none by default. */
  setServerDate(ms: number | undefined): void;
} {
  const capabilities: Capabilities = {
    ...FULL_CAPABILITIES,
    ...opts?.capabilities,
  };
  const objects = new Map<string, FakeObject>();
  const uploads = new Map<string, FakeUpload>();
  const failures = new Map<
    FakeMethod,
    { times: number; error: ObjectsError }
  >();
  let uploadSeq = 0;
  let clock = 0;
  let cors: CorsRule[] | null = null;
  let serverDate: number | undefined;

  const guard = (method: FakeMethod, ctx?: AdapterContext) => {
    if (serverDate !== undefined) {
      ctx?.onReply?.(new Headers({ date: new Date(serverDate).toUTCString() }));
    }
    const f = failures.get(method);
    if (f && f.times > 0) {
      f.times -= 1;
      throw f.error;
    }
  };
  const store = (
    key: string,
    body: Uint8Array,
    h: Partial<FakeObject> = {},
    parts?: number,
  ) => {
    const obj: FakeObject = {
      ...h,
      body,
      // As S3: a joined multipart upload's ETag ends in `-<parts>`.
      etag: parts === undefined ? etagOf(body) : `"${hashOf(body)}-${parts}"`,
      lastModified: ++clock,
    };
    objects.set(key, obj);
    return obj;
  };
  const need = (key: string, ifMatch?: string): FakeObject => {
    const o = objects.get(key);
    if (!o) throw new ObjectsError("PROVIDER", `NoSuchKey: ${key}`);
    // As S3's If-Match (and x-amz-copy-source-if-match): 412 for another version.
    if (ifMatch !== undefined && o.etag !== ifMatch) {
      throw new ObjectsError(
        "PROVIDER",
        "PreconditionFailed (HTTP 412)",
        undefined,
        { providerCode: "PreconditionFailed", status: 412 },
      );
    }
    return o;
  };
  const upload = (id: string): FakeUpload => {
    const u = uploads.get(id);
    if (!u) {
      throw new ObjectsError("PROVIDER", `NoSuchUpload: ${id}`, undefined, {
        providerCode: "NoSuchUpload",
        status: 404,
      });
    }
    return u;
  };
  const overrides = (o: {
    filename?: string;
    disposition?: string;
    contentType?: string;
  }) => {
    if (
      !capabilities.responseOverrides &&
      (o.filename !== undefined ||
        o.disposition !== undefined ||
        o.contentType !== undefined)
    ) {
      throw new ObjectsError(
        "CAPABILITY",
        "response overrides are not supported by this store (responseOverrides)",
        "responseOverrides",
      );
    }
  };

  return {
    capabilities,
    objects,
    uploads,
    fail(method, times, error) {
      failures.set(method, { times, error });
    },
    setCors(rules) {
      cors = rules;
    },
    setServerDate(ms) {
      serverDate = ms;
    },

    async presignPut(_ctx, key, o) {
      guard("presignPut");
      checkStoredHeaders(capabilities, o);
      // As the S3 adapter: every write header the uploader must send.
      const headers: Record<string, string> = {};
      if (o.contentType) headers["content-type"] = o.contentType;
      if (o.cacheControl !== undefined) {
        headers["cache-control"] = o.cacheControl;
      }
      if (o.contentDisposition !== undefined) {
        headers["content-disposition"] = o.contentDisposition;
      }
      if (o.plain) {
        // A plain link signs host only and advises the write headers.
        return {
          url: fakeUrl("put", key, {
            ttl: o.ttl,
            signedAt: o.signedAt,
            signedHeaders: "host",
          }),
          headers,
        };
      }
      if (o.contentLength !== undefined && capabilities.signedContentLength) {
        headers["content-length"] = String(o.contentLength);
      }
      if (o.ifNoneMatch && capabilities.conditionalPut) {
        headers["if-none-match"] = "*";
      }
      return {
        url: fakeUrl("put", key, { ttl: o.ttl, signedAt: o.signedAt }),
        headers,
      };
    },
    async presignGet(_ctx, key, o) {
      guard("presignGet");
      overrides(o);
      if (o.requireExpiry && !capabilities.expiringLinks) {
        throw new ObjectsError(
          "CAPABILITY",
          "links of this store do not expire (expiringLinks)",
          "expiringLinks",
        );
      }
      const q: Record<string, string | number> = {
        ttl: o.ttl,
        signedAt: o.signedAt,
      };
      if (o.filename !== undefined) q.filename = o.filename;
      if (o.disposition !== undefined) q.disposition = o.disposition;
      if (o.contentType !== undefined) q.contentType = o.contentType;
      return fakeUrl("get", key, q);
    },
    async presignPart(_ctx, key, uploadId, partNumber, o) {
      guard("presignPart");
      return fakeUrl("part", key, {
        uploadId,
        partNumber,
        ttl: o.ttl,
        signedAt: o.signedAt,
      });
    },

    async head(_ctx, key) {
      guard("head", _ctx);
      const o = objects.get(key);
      if (!o) return null;
      return {
        size: o.size ?? o.body.length,
        etag: o.etag,
        ...(o.contentType === undefined ? {} : { contentType: o.contentType }),
        lastModified: o.lastModified,
      };
    },
    async get(_ctx, key, o) {
      guard("get", _ctx);
      const obj = need(key, o?.ifMatch);
      const headers: Record<string, string> = { etag: obj.etag };
      if (obj.contentType) headers["content-type"] = obj.contentType;
      if (o?.range) {
        const [from, to] = o.range;
        // As S3: a range starting past the end is unsatisfiable. The end is
        // the size the fake reports (a test may set `size` past the body).
        if (from >= (obj.size ?? obj.body.length)) {
          throw new ObjectsError(
            "PROVIDER",
            "InvalidRange (HTTP 416)",
            undefined,
            { providerCode: "InvalidRange", status: 416 },
          );
        }
        const slice = obj.body.slice(from, to + 1);
        headers["content-range"] =
          `bytes ${from}-${from + slice.length - 1}/${obj.body.length}`;
        return new Response(slice, { status: 206, headers });
      }
      return new Response(obj.body.slice(), { status: 200, headers });
    },
    async put(_ctx, key, body, o) {
      guard("put", _ctx);
      checkStoredHeaders(capabilities, o);
      const bytes = await bytesOf(body);
      const meta: Partial<FakeObject> = {};
      if (o.contentType !== undefined) meta.contentType = o.contentType;
      if (o.cacheControl !== undefined) meta.cacheControl = o.cacheControl;
      if (o.contentDisposition !== undefined)
        meta.contentDisposition = o.contentDisposition;
      return { etag: store(key, bytes, meta).etag };
    },
    async list(_ctx, prefix, o) {
      guard("list", _ctx);
      // As S3: in UTF-8 byte order.
      const keys = [...objects.keys()]
        .filter(
          (k) =>
            k.startsWith(prefix) &&
            (o.cursor === undefined || compareUtf8(k, o.cursor) > 0),
        )
        .sort(compareUtf8);
      const page = keys.slice(0, o.limit);
      const items = page.map((key) => {
        const obj = need(key);
        return {
          key,
          size: obj.body.length,
          etag: obj.etag,
          lastModified: obj.lastModified,
        };
      });
      const last = page[page.length - 1];
      return keys.length > o.limit && last !== undefined
        ? { items, cursor: last }
        : { items };
    },
    async delete(_ctx, key) {
      guard("delete", _ctx);
      objects.delete(key);
    },
    async deleteMany(_ctx, keys) {
      guard("deleteMany");
      for (const k of keys) objects.delete(k);
      return { failed: [] };
    },
    async copy(_ctx, fromKey, toKey, o) {
      guard("copy");
      checkStoredHeaders(capabilities, o);
      const src = need(fromKey, o?.ifMatch);
      // As S3: a new content type is a metadata REPLACE, which keeps none
      // of the source's headers; otherwise they are copied.
      const meta: Partial<FakeObject> =
        o?.contentType === undefined
          ? { ...src }
          : {
              contentType: o.contentType,
              ...(o.cacheControl === undefined
                ? {}
                : { cacheControl: o.cacheControl }),
              ...(o.contentDisposition === undefined
                ? {}
                : { contentDisposition: o.contentDisposition }),
            };
      return { etag: store(toKey, src.body, meta).etag };
    },

    async createMultipart(_ctx, key, o) {
      guard("createMultipart");
      checkStoredHeaders(capabilities, o);
      const id = `upload-${++uploadSeq}`;
      const headers: Partial<FakeObject> = {};
      if (o.contentType !== undefined) headers.contentType = o.contentType;
      if (o.cacheControl !== undefined) headers.cacheControl = o.cacheControl;
      if (o.contentDisposition !== undefined)
        headers.contentDisposition = o.contentDisposition;
      uploads.set(id, { key, parts: new Map(), headers });
      return id;
    },
    async uploadPart(_ctx, _key, uploadId, partNumber, body) {
      guard("uploadPart");
      const bytes = await bytesOf(body);
      upload(uploadId).parts.set(partNumber, bytes);
      return etagOf(bytes);
    },
    async uploadPartCopy(_ctx, _key, uploadId, partNumber, fromKey, range, o) {
      guard("uploadPartCopy");
      const bytes = need(fromKey, o?.ifMatch).body.slice(
        range[0],
        range[1] + 1,
      );
      upload(uploadId).parts.set(partNumber, bytes);
      return etagOf(bytes);
    },
    async completeMultipart(_ctx, key, uploadId, parts) {
      guard("completeMultipart");
      const u = upload(uploadId);
      const chunks = [...parts]
        .sort((a, b) => a.partNumber - b.partNumber)
        .map((p) => {
          const bytes = u.parts.get(p.partNumber);
          if (!bytes || etagOf(bytes) !== p.etag) {
            throw new ObjectsError("PROVIDER", `InvalidPart: ${p.partNumber}`);
          }
          return bytes;
        });
      const whole = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const c of chunks) {
        whole.set(c, at);
        at += c.length;
      }
      uploads.delete(uploadId);
      return { etag: store(key, whole, u.headers, parts.length).etag };
    },
    async abortMultipart(_ctx, _key, uploadId) {
      guard("abortMultipart");
      // As S3: an upload already completed or aborted is NoSuchUpload.
      upload(uploadId);
      uploads.delete(uploadId);
    },
    async getCors(ctx) {
      guard("getCors", ctx);
      return cors;
    },
  };
}
