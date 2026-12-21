import {
  type GenericDataModel,
  type GenericQueryCtx,
  internalMutationGeneric,
  internalQueryGeneric,
} from "convex/server";
import { v } from "convex/values";
import type { FileMeta } from "../shared/types.js";
import { vFileMeta } from "../shared/validators.js";

/** The most ids `fileUrls`, `fileMeta` and `deleteFiles` take, as the component sends them. */
const MAX_IDS = 500;
/** The most files `deleteFiles` removes in one mutation. */
const MAX_DELETE = 100;
/** The most files `filePage` returns. */
const MAX_PAGE = 1000;

function checkIds(name: string, ids: string[], max: number): void {
  if (ids.length > max) {
    throw new Error(
      `too many ids: ${name} takes at most ${max}, got ${ids.length}`,
    );
  }
}

type SystemCtx = Pick<GenericQueryCtx<GenericDataModel>, "db">;

/** A `_storage` row's details, or `null` when the id isn't one of this app's files. */
async function metaOf(ctx: SystemCtx, id: string): Promise<FileMeta | null> {
  const normalized = ctx.db.system.normalizeId("_storage", id);
  if (normalized === null) return null;
  const file = await ctx.db.system.get("_storage", normalized);
  if (file === null) return null;
  return {
    size: file.size,
    sha256: file.sha256,
    // A real backend gives a file stored without a type `null`.
    ...(file.contentType == null ? {} : { contentType: file.contentType }),
    creationTime: file._creationTime,
  };
}

/**
 * The five internal functions the `app` provider calls to reach the app's
 * own Convex file storage. Export the result from one module of your
 * `convex/` folder (`export const { uploadUrl, fileUrls, fileMeta, filePage,
 * deleteFiles } = appStorageFunctions();`) and pass `internal.<module>` as
 * the `appStorage` option. A new set of functions is made on every call.
 */
export function appStorageFunctions() {
  return {
    uploadUrl: internalMutationGeneric({
      args: {},
      returns: v.string(),
      handler: async (ctx) => await ctx.storage.generateUploadUrl(),
    }),
    fileUrls: internalQueryGeneric({
      args: { ids: v.array(v.string()) },
      returns: v.array(v.union(v.string(), v.null())),
      handler: async (ctx, { ids }) => {
        checkIds("fileUrls", ids, MAX_IDS);
        return await Promise.all(
          ids.map(async (id) => {
            const normalized = ctx.db.system.normalizeId("_storage", id);
            return normalized === null
              ? null
              : await ctx.storage.getUrl(normalized);
          }),
        );
      },
    }),
    fileMeta: internalQueryGeneric({
      args: { ids: v.array(v.string()) },
      returns: v.array(v.union(vFileMeta, v.null())),
      handler: async (ctx, { ids }) => {
        checkIds("fileMeta", ids, MAX_IDS);
        return await Promise.all(ids.map((id) => metaOf(ctx, id)));
      },
    }),
    filePage: internalQueryGeneric({
      args: { cursor: v.union(v.string(), v.null()), numItems: v.number() },
      returns: v.object({
        files: v.array(v.object({ id: v.string(), ...vFileMeta.fields })),
        cursor: v.union(v.string(), v.null()),
      }),
      handler: async (ctx, { cursor, numItems }) => {
        if (
          !Number.isInteger(numItems) ||
          numItems < 1 ||
          numItems > MAX_PAGE
        ) {
          throw new Error(
            `filePage takes numItems from 1 to ${MAX_PAGE}, got ${numItems}`,
          );
        }
        const page = await ctx.db.system
          .query("_storage")
          .order("asc")
          .paginate({ cursor, numItems });
        return {
          files: page.page.map((file) => ({
            id: file._id as string,
            size: file.size,
            sha256: file.sha256,
            ...(file.contentType == null
              ? {}
              : { contentType: file.contentType }),
            creationTime: file._creationTime,
          })),
          cursor: page.isDone ? null : page.continueCursor,
        };
      },
    }),
    deleteFiles: internalMutationGeneric({
      args: { ids: v.array(v.string()) },
      returns: v.null(),
      handler: async (ctx, { ids }) => {
        checkIds("deleteFiles", ids, MAX_DELETE);
        for (const id of ids) {
          const normalized = ctx.db.system.normalizeId("_storage", id);
          if (normalized === null) continue;
          if ((await ctx.db.system.get("_storage", normalized)) === null) {
            continue;
          }
          await ctx.storage.delete(normalized);
        }
        return null;
      },
    }),
  };
}
