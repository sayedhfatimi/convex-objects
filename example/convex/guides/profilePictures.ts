/**
 * The "Profile pictures" guide (docs/guides/profile-pictures.md): every code
 * block in it is copied from this file, and `profilePictures.test.ts` runs
 * it. It has its own mount of the component (`components.profilePictures`).
 */
import {
  type Auth,
  type DataModelFromSchemaDefinition,
  defineTable,
  type GenericDatabaseReader,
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
  Objects,
  type StoreInput,
  type UploadTarget,
  vUploadedEvent,
} from "../../../src/client/index.js";
import { components, internal } from "../_generated/api";
import { internalQuery } from "../_generated/server";

// Not in the guide: the `profiles` table typed into the builders, as your
// app's `./_generated/server` types it once the table is in your schema.
type DataModel = DataModelFromSchemaDefinition<
  SchemaDefinition<{ profiles: typeof profiles }, true>
>;
type DatabaseReader = GenericDatabaseReader<DataModel>;
const query = queryGeneric as QueryBuilder<DataModel, "public">;
const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
const internalMutation = internalMutationGeneric as MutationBuilder<
  DataModel,
  "internal"
>;

/** Add to `stores` in `convex/objects.ts`. */
export const avatars: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-avatars",
  accept: ["image/png", "image/jpeg", "image/webp"],
  maxSize: "5 MB",
  uploadTtl: "5m",
};

/** Its key, read from env vars: an entry in your `credentials` query's map. */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: envCredentials({
    avatars: {
      accessKeyId: "R2_ACCESS_KEY_ID",
      secretAccessKey: "R2_SECRET_ACCESS_KEY",
    },
  }),
});

/** In your app this is the `objects` client of `convex/objects.ts`. */
export const objects = new Objects(components.profilePictures, {
  credentials: internal.guides.profilePictures.credentials,
  stores: { avatars },
  onUploaded: internal.guides.profilePictures.onUploaded,
});

/** Your table: one profile per user, pointing at their current picture. */
export const profiles = defineTable({
  userId: v.string(), // the identity's `subject`
  name: v.string(),
  avatar: v.optional(v.string()), // the component's object id
}).index("by_user", ["userId"]);

/** The signed-in caller's id. */
async function userOf(ctx: { auth: Auth }): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new Error("not signed in");
  return identity.subject;
}

async function profileOf(db: DatabaseReader, userId: string) {
  return await db
    .query("profiles")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
}

/**
 * Starts the caller's new picture. The store refuses a type it doesn't
 * accept (`TYPE_REFUSED`) or a size over its limit (`TOO_LARGE`) here,
 * before any bytes move; the bytes that arrive are checked again.
 */
export const startAvatarUpload = mutation({
  args: { contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const userId = await userOf(ctx);
    return await objects.createUpload(ctx, {
      store: "avatars",
      owner: userId,
      contentType,
      size,
    });
  },
});

/** Reports the caller's picture sent. It shows once it is verified. */
export const finishAvatarUpload = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    const userId = await userOf(ctx);
    const picture = await objects.get(ctx, id as ObjectId);
    if (picture?.owner !== userId) throw new Error("no such upload");
    await objects.completeUpload(ctx, { id: id as ObjectId });
    return null;
  },
});

/**
 * Set as `onUploaded`. A picture becomes the profile's only here, once its
 * bytes are verified; the previous picture is deleted.
 */
export const onUploaded = internalMutation({
  args: vUploadedEvent,
  handler: async (ctx, event): Promise<null> => {
    if (event.store !== "avatars") return null;
    const profile = await profileOf(ctx.db, event.owner);
    if (profile === null) {
      await objects.delete(ctx, event.id); // nobody to show it
      return null;
    }
    const previous = profile.avatar;
    await ctx.db.patch(profile._id, { avatar: event.id });
    if (previous !== undefined && previous !== event.id) {
      await objects.delete(ctx, previous as ObjectId);
    }
    return null;
  },
});

/**
 * Anyone signed in may see anyone's picture. `at` is the page's
 * `useTimeBucket()`, so the link is re-signed as time passes.
 */
export const avatarUrl = query({
  args: { userId: v.string(), at: v.number() },
  handler: async (ctx, { userId, at }): Promise<string | null> => {
    await userOf(ctx);
    const profile = await profileOf(ctx.db, userId);
    if (profile?.avatar === undefined) return null;
    return await objects.downloadUrl(ctx, profile.avatar as ObjectId, { at });
  },
});
