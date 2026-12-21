import type { StorageWriter } from "convex/server";
import type { GenericId } from "convex/values";
import { ObjectsError } from "../shared/types.js";
import { CONVEX_CAPABILITIES } from "./presets.js";
import { capabilityError } from "./s3/errors.js";
import { checkStoredHeaders } from "./s3/http.js";
import type {
  AdapterContext,
  ObjectAdapter,
  ObjectMeta,
  PutBody,
  StorageMeta,
  WriteHeaders,
} from "./types.js";

/**
 * Convex file storage as an adapter. The "key" is the storage id: Convex
 * allocates it on upload, so `appKeys` is false and uploads go through
 * `uploadUrl` instead of `presignPut`. URLs from `getUrl` are handed to
 * callers and never stored (they change across deployments; spike).
 */

const asId = (id: string) => id as GenericId<"_storage">;

function storageOf(ctx: AdapterContext) {
  if (!ctx.storage) throw new Error("the Convex adapter needs ctx.storage");
  return ctx.storage;
}

function writerOf(ctx: AdapterContext): StorageWriter {
  const storage = storageOf(ctx);
  if (!("generateUploadUrl" in storage)) {
    throw new Error("this Convex operation needs a writable ctx.storage");
  }
  return storage;
}

const fetchOf = (ctx: AdapterContext) => ctx.fetch ?? fetch;

async function servingUrl(ctx: AdapterContext, id: string): Promise<string> {
  const url = await storageOf(ctx).getUrl(asId(id));
  if (url === null) {
    throw new ObjectsError("NOT_FOUND", `no Convex file with id ${id}`);
  }
  return url;
}

/**
 * Reads a Convex serving URL (a range of it). Shared with the app adapter:
 * both serve from Convex file storage.
 */
export async function readFromUrl(
  ctx: AdapterContext,
  url: string,
  range?: [number, number],
): Promise<Response> {
  const res = await fetchOf(ctx)(url, {
    method: "GET",
    ...(range ? { headers: { range: `bytes=${range[0]}-${range[1]}` } } : {}),
  });
  if (!res.ok) {
    throw new ObjectsError(
      "PROVIDER",
      `Convex storage (HTTP ${res.status}) on read`,
      undefined,
      { status: res.status },
    );
  }
  // A serving endpoint that ignored `Range` answers the whole file (200):
  // never hand that back as the range.
  if (range && res.status !== 206) {
    await res.body?.cancel();
    throw new ObjectsError(
      "PROVIDER",
      `Convex storage answered HTTP ${res.status} to a range read, not 206`,
      undefined,
      { status: res.status },
    );
  }
  return res;
}

/** POSTs a body to a Convex upload URL and returns the new storage id as the etag. Shared with the app adapter. */
export async function postToUploadUrl(
  ctx: AdapterContext,
  uploadUrl: string,
  body: PutBody,
  o: WriteHeaders & { contentLength: number },
): Promise<{ etag: string }> {
  const res = await fetchOf(ctx)(uploadUrl, {
    method: "POST",
    headers: {
      "content-length": String(o.contentLength),
      ...(o.contentType === undefined ? {} : { "content-type": o.contentType }),
    },
    body,
    ...(typeof body === "object" && "getReader" in body
      ? { duplex: "half" }
      : {}),
  } as RequestInit);
  if (!res.ok) {
    throw new ObjectsError(
      "PROVIDER",
      `Convex storage (HTTP ${res.status}) on upload`,
      undefined,
      { status: res.status },
    );
  }
  const { storageId } = (await res.json()) as { storageId?: string };
  if (!storageId) {
    throw new ObjectsError(
      "PROVIDER",
      `Convex storage (HTTP ${res.status}) replied without a storageId`,
      undefined,
      { status: res.status },
    );
  }
  return { etag: storageId };
}

/** A file's `_storage` row as the adapter's `head` answers it (`etag` is the `sha256`); shared with the app adapter. */
export function objectMetaOf(meta: StorageMeta | null): ObjectMeta | null {
  if (meta === null) return null;
  return {
    size: meta.size,
    etag: meta.sha256,
    ...(meta.contentType === undefined
      ? {}
      : { contentType: meta.contentType }),
    lastModified: meta.creationTime,
  };
}

/** A Convex download link never expires: refuses `requireExpiry`, else resolves the serving URL. Shared with the app adapter. */
export async function presignConvexGet(
  o: { requireExpiry?: boolean },
  url: () => Promise<string>,
): Promise<string> {
  if (o.requireExpiry) {
    throw capabilityError("expiringLinks", "a download link that expires");
  }
  return url();
}

/** An adapter method this store can't offer: throws `CAPABILITY` naming the capability. */
export const unsupported =
  (capability: string, what: string) => async (): Promise<never> => {
    throw capabilityError(capability, what);
  };

export const convexAdapter: ObjectAdapter = {
  capabilities: CONVEX_CAPABILITIES,

  uploadUrl: (ctx) => writerOf(ctx).generateUploadUrl(),

  presignPut: unsupported(
    "appKeys",
    "a signed upload to a chosen key (use uploadUrl)",
  ),

  presignGet: (ctx, key, o) => presignConvexGet(o, () => servingUrl(ctx, key)),

  presignPart: unsupported("multipart", "multipart upload"),

  async head(ctx, key): Promise<ObjectMeta | null> {
    if (!ctx.storageMeta)
      throw new Error("the Convex adapter needs ctx.storageMeta");
    return objectMetaOf(await ctx.storageMeta(key));
  },

  // `ifMatch` needs no check: a Convex file never changes under its id.
  async get(ctx, key, o) {
    return readFromUrl(ctx, await servingUrl(ctx, key), o?.range);
  },

  async put(
    ctx,
    _key,
    body: PutBody,
    o: WriteHeaders & { contentLength: number },
  ) {
    checkStoredHeaders(CONVEX_CAPABILITIES, o);
    return postToUploadUrl(
      ctx,
      await writerOf(ctx).generateUploadUrl(),
      body,
      o,
    );
  },

  list: unsupported("list", "listing objects"),

  async delete(ctx, key) {
    await writerOf(ctx).delete(asId(key));
  },

  deleteMany: unsupported("batchDelete", "deleting many objects in one call"),
  copy: unsupported("serverSideCopy", "server-side copy"),
  createMultipart: unsupported("multipart", "multipart upload"),
  uploadPart: unsupported("multipart", "multipart upload"),
  uploadPartCopy: unsupported("uploadPartCopy", "copying a part"),
  completeMultipart: unsupported("multipart", "multipart upload"),
  abortMultipart: unsupported("multipart", "multipart upload"),
  getCors: unsupported("corsReadable", "reading CORS rules"),
};
