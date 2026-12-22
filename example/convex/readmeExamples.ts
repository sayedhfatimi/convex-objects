/**
 * Every code sample in the README and the docs' topic pages is copied from
 * this file, so the samples are type-checked against the real API by
 * `bun run check` (`samples.test.ts` holds each copy to it). Nothing here is
 * called by the example app itself; `readmeExamples.test.ts` runs it.
 *
 * It has its own mount of the component (`components.docs`), because its
 * stores are not the example app's: one `Objects` instance per mount.
 */
import { AwsClient } from "aws4fetch";
import {
  type Auth,
  cronJobs,
  type DataModelFromSchemaDefinition,
  defineTable,
  type GenericDatabaseReader,
  type GenericQueryCtx,
  internalMutationGeneric,
  internalQueryGeneric,
  type MutationBuilder,
  mutationGeneric,
  type PaginationResult,
  paginationOptsValidator,
  type QueryBuilder,
  queryGeneric,
  type SchemaDefinition,
} from "convex/server";
import { v } from "convex/values";
import {
  type AdoptOwner,
  type CheckReport,
  type CredentialsArgs,
  credentialsArgs,
  envCredentials,
  type JobItem,
  type JobStatus,
  type ObjectId,
  type ObjectInfo,
  Objects,
  type ProviderMeta,
  type QuotaUsage,
  type S3Credentials,
  type StoreInput,
  type UploadTarget,
  vDeletedEvent,
  vUploadedEvent,
} from "../../src/client/index.js";
import { components, internal } from "./_generated/api";
import { action, internalAction } from "./_generated/server";

// Not in the docs. The example app's schema has none of these tables, so
// the builders and the database reader are typed with them here, as an
// app's own `./_generated/server` types them once the tables are in its
// schema.
type DataModel = DataModelFromSchemaDefinition<
  SchemaDefinition<
    {
      files: typeof files;
      members: typeof members;
      jobs: typeof jobs;
      credentialCache: typeof credentialCache;
      userFiles: typeof userFiles;
    },
    true
  >
>;
type DatabaseReader = GenericDatabaseReader<DataModel>;
type QueryCtx = GenericQueryCtx<DataModel>;
const query = queryGeneric as QueryBuilder<DataModel, "public">;
const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
const internalQuery = internalQueryGeneric as QueryBuilder<
  DataModel,
  "internal"
>;
const internalMutation = internalMutationGeneric as MutationBuilder<
  DataModel,
  "internal"
>;

// --- Stores --------------------------------------------------------------------

/** Private uploads on Cloudflare R2: reached only through signed links. */
export const uploads: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-uploads",
  maxSize: "2 GB",
};

/** Images and PDFs in this deployment's own file storage: no bucket, no keys. */
export const media: StoreInput = {
  provider: "convex",
  maxSize: "50 MB",
  accept: ["image/*", "application/pdf"],
};

/** Public files behind your CDN: stable unsigned URLs, never overwritten. */
export const assets: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-assets",
  publicBaseUrl: "https://assets.example.com",
  cacheControl: "public, max-age=31536000, immutable",
  immutable: true,
};

/** Cold copies on Backblaze B2. */
export const archive: StoreInput = {
  provider: "b2",
  region: "eu-central-003",
  bucket: "my-app-archive",
};

/** Short-lived files: each is deleted a week after its upload. */
export const scratch: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-scratch",
  keyPrefix: "tmp/",
  expireAfter: "7d",
};

/**
 * One store for every tenant on Amazon S3: no `bucket` here, because each
 * tenant's credentials name its own. Quotas per member and per tenant.
 */
export const team: StoreInput = {
  provider: "s3",
  region: "eu-west-2",
  quota: {
    perOwner: { bytes: "10 GB" },
    perTenant: { bytes: "1 TB", count: 1_000_000 },
  },
};

/** Records on Amazon S3, reached through an IAM role (keys from STS). */
export const records: StoreInput = {
  provider: "s3",
  region: "eu-west-2",
  bucket: "my-app-records",
  linkTtl: "15m",
};

/** Photos in your app's own file storage: the files and their storage ids stay your app's. */
export const photos: StoreInput = {
  provider: "app",
  maxSize: "10 MB",
  accept: ["image/*"],
};

// Not in the docs: this file is deployed with the example but called only
// by `readmeExamples.test.ts`, where this mount is the only one with an app
// store. A real deployment declares its app stores in one mount (the
// example app's are in `objects.ts`).
export const objects = new Objects(components.docs, {
  credentials: internal.readmeExamples.credentials,
  appStorage: internal.appStorage,
  stores: { uploads, media, assets, archive, scratch, team, records, photos },
  onUploaded: internal.readmeExamples.onUploaded,
  onDeleted: internal.readmeExamples.onDeleted,
});

// --- Credentials ---------------------------------------------------------------

/** The stores whose keys sit in env vars, by the variables' names. */
const fromEnv = envCredentials({
  uploads: {
    accessKeyId: "R2_ACCESS_KEY_ID",
    secretAccessKey: "R2_SECRET_ACCESS_KEY",
  },
  assets: {
    accessKeyId: "R2_ACCESS_KEY_ID",
    secretAccessKey: "R2_SECRET_ACCESS_KEY",
  },
  scratch: {
    accessKeyId: "R2_ACCESS_KEY_ID",
    secretAccessKey: "R2_SECRET_ACCESS_KEY",
  },
  archive: { accessKeyId: "B2_KEY_ID", secretAccessKey: "B2_APPLICATION_KEY" },
});

/**
 * The only place a secret is read. The component calls it each time it
 * signs or calls a provider, from its queries, mutations and actions, uses
 * the answer in memory and keeps nothing. It is a query, so it can't fetch.
 */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: async (ctx, args): Promise<S3Credentials | null> => {
    if (args.store === "team") return tenantCredentials(args);
    if (args.store === "records") return await cachedCredentials(ctx.db);
    return await fromEnv(ctx, args);
  },
});

/** Each tenant's bucket and key, from one env var holding a JSON map. */
function tenantCredentials(args: CredentialsArgs): S3Credentials {
  const all: Record<string, S3Credentials> = JSON.parse(
    process.env.TENANT_BUCKETS ?? "{}",
  );
  const found = args.tenant === null ? undefined : all[args.tenant];
  if (found === undefined) throw new Error("no bucket for this tenant");
  return found; // { bucket, accessKeyId, secretAccessKey }
}

// --- Credentials that need network calls (STS) -------------------------------

/** Your table: the cached session for a store whose keys come from STS. */
export const credentialCache = defineTable({
  store: v.string(),
  accessKeyId: v.string(),
  secretAccessKey: v.string(),
  sessionToken: v.string(),
  expiresAt: v.number(),
}).index("by_store", ["store"]);

/** The cached session, while it has at least five minutes left. */
async function cachedCredentials(db: DatabaseReader): Promise<S3Credentials> {
  const row = await db
    .query("credentialCache")
    .withIndex("by_store", (q) => q.eq("store", "records"))
    .unique();
  if (row === null || row.expiresAt < Date.now() + 5 * 60_000) {
    throw new Error("the records session is not cached, or is expiring");
  }
  const { accessKeyId, secretAccessKey, sessionToken } = row;
  return { accessKeyId, secretAccessKey, sessionToken };
}

/** An env var, or an error naming it. */
function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "")
    throw new Error(`${name} is not set`);
  return value;
}

/** Assumes the role (STS, a network call, so an action) and caches the session. */
export const refreshRecordsCredentials = internalAction({
  args: {},
  handler: async (ctx): Promise<null> => {
    const sts = new AwsClient({
      accessKeyId: env("AWS_ACCESS_KEY_ID"),
      secretAccessKey: env("AWS_SECRET_ACCESS_KEY"),
      service: "sts",
      region: "us-east-1",
    });
    const res = await sts.fetch("https://sts.amazonaws.com/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        Action: "AssumeRole",
        Version: "2011-06-15",
        RoleArn: env("RECORDS_ROLE_ARN"),
        RoleSessionName: "convex-objects",
        DurationSeconds: "3600",
      }).toString(),
    });
    if (!res.ok) throw new Error(`AssumeRole failed with HTTP ${res.status}`);
    const xml = await res.text();
    const field = (name: string): string => {
      const found = new RegExp(`<${name}>([^<]+)</${name}>`).exec(xml)?.[1];
      if (found === undefined) throw new Error(`AssumeRole sent no ${name}`);
      return found;
    };
    await ctx.runMutation(internal.readmeExamples.saveCredentials, {
      store: "records",
      accessKeyId: field("AccessKeyId"),
      secretAccessKey: field("SecretAccessKey"),
      sessionToken: field("SessionToken"),
      expiresAt: Date.parse(field("Expiration")),
    });
    return null;
  },
});

export const saveCredentials = internalMutation({
  args: {
    store: v.string(),
    accessKeyId: v.string(),
    secretAccessKey: v.string(),
    sessionToken: v.string(),
    expiresAt: v.number(),
  },
  handler: async (ctx, session): Promise<null> => {
    const old = await ctx.db
      .query("credentialCache")
      .withIndex("by_store", (q) => q.eq("store", session.store))
      .unique();
    if (old === null) await ctx.db.insert("credentialCache", session);
    else await ctx.db.replace(old._id, session);
    return null;
  },
});

/** Export this as the default from `convex/crons.ts`: a refresh every half hour keeps an hour-long session fresh. */
export const recordsCrons = () => {
  const crons = cronJobs();
  crons.interval(
    "refresh records credentials",
    { minutes: 30 },
    internal.readmeExamples.refreshRecordsCredentials,
  );
  return crons;
};

// --- Hooks ---------------------------------------------------------------------

/** Your table: each user's files, kept by the hooks below. */
export const files = defineTable({
  owner: v.string(),
  object: v.string(), // the component's object id
  store: v.string(),
  size: v.number(),
}).index("by_object", ["object"]);

/** Set as `onUploaded`: runs once an upload is verified, in its own transaction. */
export const onUploaded = internalMutation({
  args: vUploadedEvent,
  handler: async (ctx, event): Promise<null> => {
    const row = await ctx.db
      .query("files")
      .withIndex("by_object", (q) => q.eq("object", event.id))
      .unique();
    // `replaced`: a new version of an object your app already knows.
    if (row !== null) await ctx.db.patch(row._id, { size: event.size });
    else {
      const { id: object, owner, store, size } = event;
      await ctx.db.insert("files", { owner, object, store, size });
    }
    return null;
  },
});

/** Set as `onDeleted`: runs once an object's bytes are gone from the provider. */
export const onDeleted = internalMutation({
  args: vDeletedEvent,
  handler: async (ctx, event): Promise<null> => {
    const row = await ctx.db
      .query("files")
      .withIndex("by_object", (q) => q.eq("object", event.id))
      .unique();
    if (row !== null) await ctx.db.delete(row._id);
    return null;
  },
});

// --- Who is asking ---------------------------------------------------------------

/** The signed-in caller's id: the owner of everything they upload. */
async function ownerOf(ctx: { auth: Auth }): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new Error("not signed in");
  return identity.subject;
}

/** The caller's own object, or `null`: someone else's reads as unknown. */
async function mine(
  ctx: Pick<QueryCtx, "auth" | "runQuery">,
  id: string,
): Promise<ObjectInfo | null> {
  const owner = await ownerOf(ctx);
  const object = await objects.get(ctx, id as ObjectId);
  return object?.owner === owner ? object : null;
}

/** As `mine`, throwing the same error for someone else's object as for none. */
async function requireMine(
  ctx: Pick<QueryCtx, "auth" | "runQuery">,
  id: string,
): Promise<ObjectInfo> {
  const object = await mine(ctx, id);
  if (object === null) throw new Error("no such file");
  return object;
}

// --- Uploads and downloads ----------------------------------------------------

/** Starts the caller's upload and returns where the browser sends the bytes. */
export const startUpload = mutation({
  args: { contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx); // from the identity, never an argument
    return await objects.createUpload(ctx, {
      store: "uploads",
      owner,
      contentType,
      size,
    });
  },
});

/** Reports the caller's upload sent; the component then verifies it. */
export const finishUpload = mutation({
  args: {
    id: v.string(),
    parts: v.optional(
      v.array(v.object({ partNumber: v.number(), etag: v.string() })),
    ),
    storageId: v.optional(v.string()),
  },
  handler: async (ctx, { id, parts, storageId }): Promise<null> => {
    await requireMine(ctx, id);
    await objects.completeUpload(ctx, {
      id: id as ObjectId,
      ...(parts === undefined ? {} : { parts }), // multipart
      ...(storageId === undefined ? {} : { storageId }), // Convex storage
    });
    return null;
  },
});

/**
 * A link to the caller's file, or `null`. Pass `useTimeBucket()` as `at`:
 * it ticks every five minutes, so this subscription re-runs and the page
 * never holds an expired link.
 */
export const fileUrl = query({
  args: { id: v.string(), at: v.number() },
  handler: async (ctx, { id, at }): Promise<string | null> => {
    if ((await mine(ctx, id)) === null) return null;
    return await objects.downloadUrl(ctx, id as ObjectId, { at });
  },
});

/** A ten-minute link that saves the file as `filename` (R2 honours it). */
export const fileDownload = query({
  args: { id: v.string(), at: v.number(), filename: v.string() },
  handler: async (ctx, { id, at, filename }): Promise<string | null> => {
    if ((await mine(ctx, id)) === null) return null;
    return await objects.downloadUrl(ctx, id as ObjectId, {
      at,
      ttl: "10m",
      filename,
    });
  },
});

/** The caller's objects, every status included: by store, then oldest first. */
export const myObjects = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (
    ctx,
    { paginationOpts },
  ): Promise<PaginationResult<ObjectInfo>> => {
    const owner = await ownerOf(ctx);
    return await objects.list(ctx, { owner, paginationOpts });
  },
});

/** As `startUpload`, from an action: past the store's multipart threshold the target has a URL per part. */
export const startLargeUpload = action({
  args: { contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx);
    return await objects.createUpload(ctx, {
      store: "uploads",
      owner,
      contentType,
      size,
    });
  },
});

/** An upload to a key your app chooses: one per user and name, so a second is `KEY_TAKEN`. */
export const startNamedUpload = mutation({
  args: { name: v.string(), contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { name, contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx);
    return await objects.createUpload(ctx, {
      store: "uploads",
      owner,
      key: `users/${owner}/${name}`,
      contentType,
      size,
    });
  },
});

/** A plain link, for a client that can't send the headers a hardened link signs: only `host` is signed, so the type is advice. */
export const startPlainUpload = mutation({
  args: { size: v.number() },
  handler: async (
    ctx,
    { size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx);
    return await objects.createUpload(ctx, {
      store: "uploads",
      owner,
      size,
      plainPut: true, // no contentType: verification records the stored one
    });
  },
});

/** A fresh link for the caller's upload whose link expired before the bytes were sent. */
export const refreshUploadLink = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<UploadTarget> => {
    const owner = await ownerOf(ctx); // another owner's upload is NOT_FOUND
    return await objects.uploadTarget(ctx, { id: id as ObjectId, owner });
  },
});

/** Saves the caller's drafts by name: a name saved before is replaced, keeping its id. */
export const saveDrafts = mutation({
  args: {
    files: v.array(
      v.object({ name: v.string(), contentType: v.string(), size: v.number() }),
    ),
  },
  handler: async (
    ctx,
    { files },
  ): Promise<{ ids: ObjectId[]; targets: UploadTarget[] }> => {
    const owner = await ownerOf(ctx);
    return await objects.uploadLinks(ctx, {
      store: "uploads",
      owner,
      overwrite: true, // the caller's own ready drafts become replaces
      items: files.map(({ name, contentType, size }) => ({
        key: `drafts/${owner}/${name}`,
        contentType,
        size,
        expiresAt: Date.now() + 30 * 24 * 60 * 60_000,
      })),
    });
  },
});

/** Starts a new version of the caller's file; finish it with `finishUpload`. Its id stays the same. */
export const startReplace = mutation({
  args: { id: v.string(), contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { id, contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    await requireMine(ctx, id);
    return await objects.replace(ctx, id as ObjectId, { contentType, size });
  },
});

/** An upload to this deployment's file storage: finish it with its `storageId`. */
export const startMediaUpload = mutation({
  args: { contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx);
    return await objects.createUpload(ctx, {
      store: "media",
      owner,
      contentType,
      size,
    });
  },
});

/** A public file's stable URL. Public by design: nothing to authorise. */
export const assetUrl = query({
  args: { key: v.string() },
  handler: async (ctx, { key }): Promise<string | null> =>
    await objects.publicUrl(ctx, { store: "assets", key }),
});

/** A scratch upload that lives a day, not the store's week. */
export const startScratchUpload = mutation({
  args: { contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx);
    return await objects.createUpload(ctx, {
      store: "scratch",
      owner,
      contentType,
      size,
      expiresAt: Date.now() + 24 * 60 * 60_000,
    });
  },
});

/** Keeps the caller's file for `days` more from now, or for good with `null`. */
export const keepFile = mutation({
  args: { id: v.string(), days: v.union(v.number(), v.null()) },
  handler: async (ctx, { id, days }): Promise<null> => {
    await requireMine(ctx, id);
    await objects.updateMetadata(ctx, id as ObjectId, {
      expiresAt: days === null ? null : Date.now() + days * 24 * 60 * 60_000,
    });
    return null;
  },
});

/** Deletes the caller's file: a tombstone once its bytes are gone. */
export const deleteFile = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    await requireMine(ctx, id);
    await objects.delete(ctx, id as ObjectId);
    return null;
  },
});

// --- Your app's own file storage --------------------------------------------------

/** Your table, from before the component: each file your app stored, and whose it is. */
export const userFiles = defineTable({
  owner: v.string(),
  storageId: v.id("_storage"),
}).index("by_storageId", ["storageId"]);

/** Takes a photo's bytes and stores them itself, so the storage id it registers is never a caller's. */
export const uploadPhoto = action({
  args: { bytes: v.bytes(), contentType: v.string() },
  handler: async (ctx, { bytes, contentType }): Promise<ObjectId> => {
    const owner = await ownerOf(ctx);
    const storageId = await ctx.storage.store(
      new Blob([bytes], { type: contentType }),
    );
    try {
      return await ctx.runMutation(internal.readmeExamples.savePhoto, {
        owner,
        storageId,
      });
    } catch (error) {
      // Refused (too large, not an image, over quota): the file is still
      // yours, and nothing holds it.
      await ctx.storage.delete(storageId);
      throw error;
    }
  },
});

/** Registers a photo your code just stored, in one transaction with your own row for it. */
export const savePhoto = internalMutation({
  args: { owner: v.string(), storageId: v.id("_storage") },
  handler: async (ctx, { owner, storageId }): Promise<ObjectId> => {
    const id = await objects.register(ctx, {
      store: "photos",
      key: storageId,
      owner,
    });
    await ctx.db.insert("userFiles", { owner, storageId });
    return id;
  },
});

/** Registers the files already in your app's storage that a `userFiles` row names. */
export const adoptPhotos = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> =>
    await objects.adopt(ctx, {
      store: "photos",
      prefix: "", // the app's storage has no prefixes
      owner: internal.readmeExamples.photoOwners,
    }),
});

/** Each file's owner, from your `userFiles` row; `null` skips a file no row names. */
export const photoOwners = internalQuery({
  args: { store: v.string(), keys: v.array(v.string()) },
  handler: async (ctx, { keys }): Promise<(string | null)[]> =>
    await Promise.all(
      keys.map(async (key) => {
        const storageId = ctx.db.system.normalizeId("_storage", key);
        if (storageId === null) return null;
        const row = await ctx.db
          .query("userFiles")
          .withIndex("by_storageId", (q) => q.eq("storageId", storageId))
          .first();
        return row?.owner ?? null;
      }),
    ),
});

/** Lets go of a photo registered by mistake, or one your app deleted itself: its file is not touched. */
export const forgetPhoto = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    await objects.forget(ctx, id as ObjectId);
    return null;
  },
});

// --- Server-side ------------------------------------------------------------------

/** Saves the caller's settings as a small JSON object; a second save replaces it, keeping its id. */
export const saveSettings = action({
  args: { json: v.string() },
  handler: async (ctx, { json }): Promise<ObjectId> => {
    const owner = await ownerOf(ctx);
    return await objects.put(ctx, {
      store: "uploads",
      owner,
      key: `users/${owner}/settings.json`,
      body: json,
      contentType: "application/json",
    });
  },
});

/** The first kilobyte of an object, read on the server. */
export const firstKilobyte = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<ArrayBuffer | null> => {
    const link = await objects.read(ctx, id as ObjectId, { range: [0, 1023] });
    if (link === null) return null;
    const res = await fetch(link.url, { headers: link.headers });
    if (!res.ok) throw new Error(`read failed with HTTP ${res.status}`);
    return await res.arrayBuffer();
  },
});

/** What the provider holds for an object: size, etag, type, last modified. */
export const providerView = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<ProviderMeta | null> =>
    await objects.head(ctx, id as ObjectId),
});

/** One page of what is in the bucket under `prefix`, registered or not. */
export const bucketPage = internalAction({
  args: { prefix: v.string(), cursor: v.optional(v.string()) },
  handler: async (ctx, { prefix, cursor }) =>
    await objects.listProvider(ctx, {
      store: "uploads",
      prefix,
      ...(cursor === undefined ? {} : { cursor }),
    }),
});

// --- Copy and move ----------------------------------------------------------------

/** Your table: which caller started which job. */
export const jobs = defineTable({ owner: v.string(), jobId: v.string() }).index(
  "by_job",
  ["jobId"],
);

/** Copies the caller's file to the archive: a new object, the original untouched. */
export const archiveCopy = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<string> => {
    const { owner } = await requireMine(ctx, id);
    const jobId = await objects.copy(ctx, {
      from: id as ObjectId,
      to: { store: "archive" },
    });
    await ctx.db.insert("jobs", { owner, jobId });
    return jobId;
  },
});

/** Publishes the caller's notes on the CDN at a key you choose, served as Markdown. */
export const publishNotes = mutation({
  args: { id: v.string(), slug: v.string() },
  handler: async (ctx, { id, slug }): Promise<string> => {
    const { owner } = await requireMine(ctx, id);
    const jobId = await objects.copy(ctx, {
      from: id as ObjectId,
      to: {
        store: "assets",
        key: `notes/${slug}.md`, // refused if any object holds it
        contentType: "text/markdown",
      },
    });
    await ctx.db.insert("jobs", { owner, jobId });
    return jobId;
  },
});

/** Moves the caller's file to the archive: same id, so every reference stays valid. */
export const archiveMove = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<string> => {
    const { owner } = await requireMine(ctx, id);
    const jobId = await objects.move(ctx, {
      from: id as ObjectId,
      to: { store: "archive" },
    });
    await ctx.db.insert("jobs", { owner, jobId });
    return jobId;
  },
});

/** Renames the caller's file in place: a move to an exact key in the same store, same id. */
export const renameFile = mutation({
  args: { id: v.string(), name: v.string() },
  handler: async (ctx, { id, name }): Promise<string> => {
    const { owner, store } = await requireMine(ctx, id);
    const jobId = await objects.move(ctx, {
      from: id as ObjectId,
      to: { store, key: `users/${owner}/${name}` }, // refused if any object holds it
    });
    await ctx.db.insert("jobs", { owner, jobId });
    return jobId;
  },
});

/** A job's progress, for the caller who started it; `null` for anyone else. */
export const jobProgress = query({
  args: { jobId: v.string() },
  handler: async (ctx, { jobId }): Promise<JobStatus | null> => {
    const owner = await ownerOf(ctx);
    const row = await ctx.db
      .query("jobs")
      .withIndex("by_job", (q) => q.eq("jobId", jobId))
      .unique();
    if (row === null || row.owner !== owner) return null;
    return await objects.job(ctx, jobId);
  },
});

/** Moves every object of one store to another provider, ids unchanged. */
export const moveAllToArchive = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> =>
    await objects.move(ctx, {
      from: { store: "uploads", prefix: "" },
      to: { store: "archive" },
    }),
});

/** Backs a file up to a write URL another system signed: this app holds no backup credential. */
export const backUp = internalAction({
  args: { id: v.string(), url: v.string() },
  handler: async (ctx, { id, url }): Promise<string> =>
    await objects.copyToUrl(ctx, id as ObjectId, { url }),
});

/** Refills a file's bytes from a backup's signed GET, keeping its id. */
export const restore = internalAction({
  args: { id: v.string(), url: v.string() },
  handler: async (ctx, { id, url }): Promise<string> =>
    await objects.restoreFromUrl(ctx, id as ObjectId, { url }),
});

/** A backup to a server on your own network (http, a private address). */
export const backUpToNas = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<string> =>
    await objects.copyToUrl(ctx, id as ObjectId, {
      url: `http://192.168.1.20:9000/backups/${id}`,
      allowPrivateNetwork: true, // this call only
    }),
});

/** The hosts users may import from: your own rule, checked before the component's guard. */
const IMPORT_HOSTS = ["images.example.com", "cdn.example.org"];

/** Imports a file from a URL the caller gives, into their uploads. */
export const importFromUrl = action({
  args: { url: v.string(), contentType: v.string() },
  handler: async (
    ctx,
    { url, contentType },
  ): Promise<{ jobId: string; id: ObjectId }> => {
    const owner = await ownerOf(ctx);
    const { protocol, hostname } = new URL(url);
    if (protocol !== "https:" || !IMPORT_HOSTS.includes(hostname)) {
      throw new Error("imports are allowed only from the listed hosts");
    }
    return await objects.createFromUrl(ctx, {
      store: "uploads",
      owner,
      url,
      contentType,
    });
  },
});

// --- Adoption ---------------------------------------------------------------------

/** Registers what is already under `legacy/` in the uploads bucket. */
export const adoptLegacy = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> =>
    await objects.adopt(ctx, {
      store: "uploads",
      prefix: "legacy/",
      owner: internal.readmeExamples.legacyOwners,
    }),
});

/** Each legacy key names its owner: `legacy/<userId>/<file>`. `null` skips a key. */
export const legacyOwners = internalQuery({
  args: { store: v.string(), keys: v.array(v.string()) },
  handler: async (_ctx, { keys }): Promise<(string | null)[]> =>
    keys.map((key) => {
      const [, userId, ...file] = key.split("/");
      return userId && file.length > 0 ? userId : null;
    }),
});

/** Registers `shared/`, where every tenant's files sit in one bucket: each key names its tenant. */
export const adoptShared = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> =>
    await objects.adopt(ctx, {
      store: "uploads",
      prefix: "shared/",
      owner: internal.readmeExamples.sharedOwners,
    }),
});

/** `shared/<tenant>/<userId>/<file>`: the owner and the key's own tenant. `null` skips a key. */
export const sharedOwners = internalQuery({
  args: { store: v.string(), keys: v.array(v.string()) },
  handler: async (_ctx, { keys }): Promise<(AdoptOwner | null)[]> =>
    keys.map((key) => {
      const [, tenant, userId, ...file] = key.split("/");
      return tenant && userId && file.length > 0
        ? { owner: userId, tenant }
        : null;
    }),
});

/** Reports a tenant's drift: objects registered under its prefix that the bucket no longer has. */
export const reconcileTenant = internalMutation({
  args: { tenant: v.string() },
  handler: async (ctx, { tenant }): Promise<string> =>
    await objects.reconcile(ctx, {
      store: "team",
      prefix: `${tenant}/`,
      tenant,
    }),
});

/** The objects a reconcile job found missing, a page at a time. */
export const missingObjects = internalQuery({
  args: { jobId: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (
    ctx,
    { jobId, paginationOpts },
  ): Promise<PaginationResult<JobItem>> =>
    await objects.jobItems(ctx, jobId, { status: "missing", paginationOpts }),
});

// --- Bucket check -----------------------------------------------------------------

/** Checks each S3 store for the app's origin; run it after any change to a bucket. */
export const checkBuckets = internalAction({
  args: {},
  handler: async (ctx): Promise<CheckReport[]> => {
    const reports: CheckReport[] = [];
    for (const store of ["uploads", "assets", "archive", "scratch"]) {
      reports.push(
        await objects.check(ctx, {
          store,
          origins: ["https://app.example.com"],
        }),
      );
    }
    return reports;
  },
});

// --- Tenants ----------------------------------------------------------------------

/** Your table: who belongs to which tenant. */
export const members = defineTable({
  tokenIdentifier: v.string(), // from `ctx.auth.getUserIdentity()`
  tenant: v.string(),
}).index("by_token", ["tokenIdentifier"]);

/** The caller and their tenant, from your `members` row: never from an argument. */
async function memberOf(ctx: {
  auth: Auth;
  db: DatabaseReader;
}): Promise<{ owner: string; tenant: string }> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new Error("not signed in");
  const member = await ctx.db
    .query("members")
    .withIndex("by_token", (q) =>
      q.eq("tokenIdentifier", identity.tokenIdentifier),
    )
    .unique();
  if (member === null) throw new Error("not a member of any tenant");
  return { owner: identity.subject, tenant: member.tenant };
}

/** An upload for the caller's tenant. The key starts with the tenant, so tenants never collide. */
export const startTeamUpload = mutation({
  args: { name: v.string(), contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { name, contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const { owner, tenant } = await memberOf(ctx);
    return await objects.createUpload(ctx, {
      store: "team",
      owner,
      tenant,
      key: `${tenant}/${name}`,
      contentType,
      size,
    });
  },
});

/** Links to the tenant's daily files, for any member, in order; `null` for a day not there. */
export const dayLinks = query({
  args: { days: v.array(v.string()), at: v.number() },
  handler: async (ctx, { days, at }): Promise<(string | null)[]> => {
    const { tenant } = await memberOf(ctx);
    const refs = days.map((day) => ({
      store: "team",
      key: `${tenant}/days/${day}.parquet`,
      tenant,
    }));
    return await objects.downloadUrls(ctx, refs, { at });
  },
});

/** The caller's own usage and their tenant's, against the `team` store's quota. */
export const teamUsage = query({
  args: {},
  handler: async (ctx): Promise<QuotaUsage | null> => {
    const { owner, tenant } = await memberOf(ctx);
    return await objects.usage(ctx, { store: "team", owner, tenant });
  },
});

/** The tenant's registered files under one project, by key, a page at a time. */
export const projectFiles = query({
  args: { project: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (
    ctx,
    { project, paginationOpts },
  ): Promise<PaginationResult<ObjectInfo>> => {
    const { tenant } = await memberOf(ctx);
    return await objects.listPrefix(ctx, {
      store: "team",
      prefix: `${tenant}/projects/${project}/`,
      tenant,
      paginationOpts,
    });
  },
});

/** Deletes everything the tenant has under one project, as a job. */
export const deleteProject = mutation({
  args: { project: v.string() },
  handler: async (ctx, { project }): Promise<string> => {
    const { tenant } = await memberOf(ctx);
    if (project === "" || project.includes("/")) {
      throw new Error("not a project name");
    }
    return await objects.deletePrefix(ctx, {
      store: "team",
      prefix: `${tenant}/projects/${project}/`,
      tenant,
    });
  },
});
