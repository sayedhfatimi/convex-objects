/**
 * The "Video uploads" guide (docs/guides/video-uploads.md): every code block
 * in it is copied from this file, and `videoUploads.test.ts` runs it. It has
 * its own mount of the component (`components.videoUploads`).
 */
import {
  type Auth,
  type DataModelFromSchemaDefinition,
  defineTable,
  type GenericQueryCtx,
  internalMutationGeneric,
  type MutationBuilder,
  mutationGeneric,
  type QueryBuilder,
  queryGeneric,
  type SchemaDefinition,
} from "convex/server";
import { v } from "convex/values";
import {
  credentialsArgs,
  envCredentials,
  type ObjectId,
  type ObjectInfo,
  Objects,
  type StoreInput,
  type UploadTarget,
  vUploadedEvent,
} from "../../../src/client/index.js";
import { components, internal } from "../_generated/api";
import { action, internalQuery } from "../_generated/server";

// Not in the guide: the `library` table typed into the builders, as your
// app's `./_generated/server` types it once the table is in your schema.
type DataModel = DataModelFromSchemaDefinition<
  SchemaDefinition<{ library: typeof library }, true>
>;
type QueryCtx = GenericQueryCtx<DataModel>;
const query = queryGeneric as QueryBuilder<DataModel, "public">;
const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
const internalMutation = internalMutationGeneric as MutationBuilder<
  DataModel,
  "internal"
>;

/**
 * Add to `stores` in `convex/objects.ts`. From 100 MiB a file goes up in
 * 64 MiB parts, and each part's link lives six hours, so a slow connection
 * finishes before its links expire.
 */
export const videos: StoreInput = {
  provider: "s3",
  region: "eu-west-2",
  bucket: "my-app-videos",
  accept: ["video/*"],
  maxSize: "20 GB",
  multipartThreshold: "100 MiB",
  partSize: "64 MiB",
  uploadTtl: "6h",
};

/** Its key, read from env vars: an entry in your `credentials` query's map. */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: envCredentials({
    videos: {
      accessKeyId: "AWS_ACCESS_KEY_ID",
      secretAccessKey: "AWS_SECRET_ACCESS_KEY",
    },
  }),
});

/** In your app this is the `objects` client of `convex/objects.ts`. */
export const objects = new Objects(components.videoUploads, {
  credentials: internal.guides.videoUploads.credentials,
  stores: { videos },
  onUploaded: internal.guides.videoUploads.onUploaded,
});

/** Your table: each person's finished videos. */
export const library = defineTable({
  owner: v.string(),
  object: v.string(), // the component's object id
  title: v.string(),
  size: v.number(),
}).index("by_owner", ["owner"]);

/** The signed-in caller's id. */
async function ownerOf(ctx: { auth: Auth }): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new Error("not signed in");
  return identity.subject;
}

/** The caller's own upload, or the same error as for none. */
async function requireOwn(
  ctx: Pick<QueryCtx, "auth" | "runQuery">,
  id: string,
): Promise<ObjectInfo> {
  const owner = await ownerOf(ctx);
  const video = await objects.get(ctx, id as ObjectId);
  if (video?.owner !== owner) throw new Error("no such upload");
  return video;
}

/**
 * Starts the caller's video. An action, because a multipart upload starts
 * with a call to the provider: from a mutation it would throw `CAPABILITY`.
 */
export const startVideoUpload = action({
  args: { title: v.string(), contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { title, contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx);
    return await objects.createUpload(ctx, {
      store: "videos",
      owner,
      contentType,
      size,
      metadata: { title },
    });
  },
});

/** Reports the caller's video sent, with each part's ETag; the component joins the parts and verifies the result. */
export const finishVideoUpload = mutation({
  args: {
    id: v.string(),
    parts: v.optional(
      v.array(v.object({ partNumber: v.number(), etag: v.string() })),
    ),
  },
  handler: async (ctx, { id, parts }): Promise<null> => {
    await requireOwn(ctx, id);
    await objects.completeUpload(ctx, {
      id: id as ObjectId,
      ...(parts === undefined ? {} : { parts }),
    });
    return null;
  },
});

/** The caller gave up: deleting the pending upload aborts its parts and frees its quota now. */
export const cancelVideoUpload = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    const video = await requireOwn(ctx, id);
    if (video.status === "pending") await objects.delete(ctx, video.id);
    return null;
  },
});

/** Set as `onUploaded`: a verified video joins the owner's library. */
export const onUploaded = internalMutation({
  args: vUploadedEvent,
  handler: async (ctx, event): Promise<null> => {
    if (event.store !== "videos" || event.replaced) return null;
    const info = await objects.get(ctx, event.id);
    const title = info?.metadata?.title;
    await ctx.db.insert("library", {
      owner: event.owner,
      object: event.id,
      title: typeof title === "string" ? title : "untitled",
      size: event.size,
    });
    return null;
  },
});

/** The caller's finished videos, newest first. */
export const myVideos = query({
  args: {},
  handler: async (ctx) => {
    const owner = await ownerOf(ctx);
    return await ctx.db
      .query("library")
      .withIndex("by_owner", (q) => q.eq("owner", owner))
      .order("desc")
      .take(50);
  },
});
