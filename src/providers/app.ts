import { ObjectsError } from "../shared/types.js";
import { postToUploadUrl, readFromUrl } from "./convex.js";
import { APP_CAPABILITIES } from "./presets.js";
import { capabilityError } from "./s3/errors.js";
import { checkStoredHeaders } from "./s3/http.js";
import type {
  AdapterContext,
  ListedObject,
  ObjectAdapter,
  ObjectMeta,
  PutBody,
  StorageMeta,
  WriteHeaders,
} from "./types.js";

/**
 * The app's own Convex file storage as an adapter. As on `convex` the key is
 * the storage id and uploads go through `uploadUrl`; unlike it, the adapter
 * reaches storage through the app's five functions (`ctx.app`), not a storage
 * handle, so it works from the component's actions too.
 */

/** The most ids `fileUrls` and `fileMeta` take, and the most files `deleteFiles` removes. */
const MAX_READ = 500;
const MAX_DELETE = 100;

function appOf(ctx: AdapterContext): NonNullable<AdapterContext["app"]> {
  if (!ctx.app) throw new Error("the app adapter needs ctx.app");
  return ctx.app;
}

async function runMutation(
  ctx: AdapterContext,
  name: keyof NonNullable<AdapterContext["app"]>["handles"],
  args: Record<string, unknown>,
): Promise<unknown> {
  const app = appOf(ctx);
  if (!app.runMutation) {
    throw new Error(
      "this app operation needs a context that can run mutations",
    );
  }
  return app.runMutation(app.handles[name], args);
}

async function fileUrls(
  ctx: AdapterContext,
  keys: string[],
): Promise<(string | null)[]> {
  const app = appOf(ctx);
  return (await app.runQuery(app.handles.fileUrls, {
    ids: keys,
  })) as (string | null)[];
}

async function fileMeta(
  ctx: AdapterContext,
  keys: string[],
): Promise<(StorageMeta | null)[]> {
  const app = appOf(ctx);
  return (await app.runQuery(app.handles.fileMeta, {
    ids: keys,
  })) as (StorageMeta | null)[];
}

const metaOf = (meta: StorageMeta | null): ObjectMeta | null =>
  meta === null
    ? null
    : {
        size: meta.size,
        etag: meta.sha256,
        ...(meta.contentType === undefined
          ? {}
          : { contentType: meta.contentType }),
        lastModified: meta.creationTime,
      };

async function servingUrl(ctx: AdapterContext, id: string): Promise<string> {
  const url = (await fileUrls(ctx, [id]))[0];
  if (url === null || url === undefined) {
    throw new ObjectsError(
      "NOT_FOUND",
      `no file with id ${id} in the app's storage`,
    );
  }
  return url;
}

/** An adapter method this store can't offer: throws `CAPABILITY` naming the capability. */
const unsupported =
  (capability: string, what: string) => async (): Promise<never> => {
    throw capabilityError(capability, what);
  };

export const appAdapter: ObjectAdapter = {
  capabilities: APP_CAPABILITIES,
  listOrder: "creation",

  uploadUrl: async (ctx) => (await runMutation(ctx, "uploadUrl", {})) as string,

  presignPut: unsupported(
    "appKeys",
    "a signed upload to a chosen key (use uploadUrl)",
  ),

  async presignGet(ctx, key, o) {
    if (o.requireExpiry) {
      throw capabilityError("expiringLinks", "a download link that expires");
    }
    return servingUrl(ctx, key);
  },

  presignPart: unsupported("multipart", "multipart upload"),

  async head(ctx, key) {
    return metaOf((await fileMeta(ctx, [key]))[0] ?? null);
  },

  async headMany(ctx, keys) {
    if (keys.length > MAX_READ) {
      throw new Error(
        `headMany takes at most ${MAX_READ} keys, got ${keys.length}`,
      );
    }
    if (keys.length === 0) return [];
    return (await fileMeta(ctx, keys)).map(metaOf);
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
    checkStoredHeaders(APP_CAPABILITIES, o);
    const url = (await runMutation(ctx, "uploadUrl", {})) as string;
    return postToUploadUrl(ctx, url, body, o);
  },

  async list(ctx, prefix, o) {
    if (prefix !== "") {
      throw new ObjectsError(
        "KEY_INVALID",
        "the app's storage has no key prefixes: list it with an empty prefix",
      );
    }
    const app = appOf(ctx);
    const page = (await app.runQuery(app.handles.filePage, {
      cursor: o.cursor ?? null,
      numItems: o.limit,
    })) as {
      files: (StorageMeta & { id: string })[];
      cursor: string | null;
    };
    const items: ListedObject[] = page.files.map((f) => ({
      key: f.id,
      size: f.size,
      etag: f.sha256,
      lastModified: f.creationTime,
      ...(f.contentType === undefined ? {} : { contentType: f.contentType }),
    }));
    return page.cursor === null ? { items } : { items, cursor: page.cursor };
  },

  async delete(ctx, key) {
    await runMutation(ctx, "deleteFiles", { ids: [key] });
  },

  async deleteMany(ctx, keys) {
    for (let i = 0; i < keys.length; i += MAX_DELETE) {
      await runMutation(ctx, "deleteFiles", {
        ids: keys.slice(i, i + MAX_DELETE),
      });
    }
    return { failed: [] };
  },

  copy: unsupported("serverSideCopy", "server-side copy"),
  createMultipart: unsupported("multipart", "multipart upload"),
  uploadPart: unsupported("multipart", "multipart upload"),
  uploadPartCopy: unsupported("uploadPartCopy", "copying a part"),
  completeMultipart: unsupported("multipart", "multipart upload"),
  abortMultipart: unsupported("multipart", "multipart upload"),
  getCors: unsupported("corsReadable", "reading CORS rules"),
};
