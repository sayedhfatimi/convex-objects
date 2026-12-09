/**
 * The "Worker outputs" guide (docs/guides/worker-outputs.md): every code
 * block in it is copied from this file, and `workerOutputs.test.ts` runs it.
 * It has its own mount of the component (`components.workerOutputs`).
 */
import {
  type Auth,
  type DataModelFromSchemaDefinition,
  defineTable,
  type GenericDatabaseReader,
  internalQueryGeneric,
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
} from "../../../src/client/index.js";
import { components, internal } from "../_generated/api";
import { action } from "../_generated/server";

// Not in the guide: the `workers` table typed into the builders, as your
// app's `./_generated/server` types it once the table is in your schema.
type DataModel = DataModelFromSchemaDefinition<
  SchemaDefinition<{ workers: typeof workers }, true>
>;
type DatabaseReader = GenericDatabaseReader<DataModel>;
const query = queryGeneric as QueryBuilder<DataModel, "public">;
const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
const internalQuery = internalQueryGeneric as QueryBuilder<
  DataModel,
  "internal"
>;

/**
 * Add to `stores` in `convex/objects.ts`. A run's outputs no worker
 * reported are completed by the sweep after `pendingTtl`, if their bytes
 * arrived; links live an hour, enough for a run.
 */
export const outputs: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-outputs",
  keyPrefix: "runs/",
  pendingTtl: "2h",
  uploadTtl: "1h",
};

/** Its key, read from env vars: an entry in your `credentials` query's map. */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: envCredentials({
    outputs: {
      accessKeyId: "R2_ACCESS_KEY_ID",
      secretAccessKey: "R2_SECRET_ACCESS_KEY",
    },
  }),
});

/** In your app this is the `objects` client of `convex/objects.ts`. */
export const objects = new Objects(components.workerOutputs, {
  credentials: internal.guides.workerOutputs.credentials,
  stores: { outputs },
});

/** Your table: the machines allowed to write, each with its own identity. */
export const workers = defineTable({
  tokenIdentifier: v.string(), // the worker's own identity
  name: v.string(), // `ingest-1`: names its keys and owns its objects
}).index("by_token", ["tokenIdentifier"]);

/** The worker making the call, from its identity: a person signed in is refused. */
async function workerOf(ctx: {
  auth: Auth;
  db: DatabaseReader;
}): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new Error("not signed in");
  const worker = await ctx.db
    .query("workers")
    .withIndex("by_token", (q) =>
      q.eq("tokenIdentifier", identity.tokenIdentifier),
    )
    .unique();
  if (worker === null) throw new Error("not a worker");
  return worker.name;
}

/** For actions, which can't read the database themselves. */
export const callingWorker = internalQuery({
  args: {},
  handler: async (ctx): Promise<string> => await workerOf(ctx),
});

/**
 * A link for each of a run's files, in order. Keys are the worker's own
 * layout: `runs/<worker>/<run>/<file>`. From an action, a list over 500 is
 * registered in transactions of 500.
 */
export const outputLinks = action({
  args: {
    run: v.string(),
    files: v.array(
      v.object({ name: v.string(), contentType: v.string(), size: v.number() }),
    ),
  },
  handler: async (
    ctx,
    { run, files },
  ): Promise<{ ids: ObjectId[]; targets: UploadTarget[] }> => {
    const worker = await ctx.runQuery(
      internal.guides.workerOutputs.callingWorker,
    );
    return await objects.uploadLinks(ctx, {
      store: "outputs",
      owner: worker,
      items: files.map(({ name, contentType, size }) => ({
        key: `runs/${worker}/${run}/${name}`,
        contentType,
        size,
      })),
    });
  },
});

/** The worker reports what it sent: one call for the whole batch (at most 500 ids). */
export const outputsSent = mutation({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, { ids }): Promise<null> => {
    const worker = await workerOf(ctx);
    for (const id of ids) {
      const output = await objects.get(ctx, id as ObjectId);
      if (output?.owner !== worker) throw new Error("not this worker's output");
    }
    await objects.completeUpload(ctx, { ids: ids as ObjectId[] });
    return null;
  },
});

/**
 * The run's manifest: a small JSON object written and registered in one
 * step. Writing it again replaces it, keeping its id.
 */
export const writeManifest = action({
  args: { run: v.string(), manifest: v.string() },
  handler: async (ctx, { run, manifest }): Promise<ObjectId> => {
    const worker = await ctx.runQuery(
      internal.guides.workerOutputs.callingWorker,
    );
    return await objects.put(ctx, {
      store: "outputs",
      owner: worker,
      key: `runs/${worker}/${run}/manifest.json`,
      body: manifest,
      contentType: "application/json",
    });
  },
});

/** Links to a run's files by key, for anyone signed in; `null` for one not (yet) ready. */
export const runLinks = query({
  args: {
    worker: v.string(),
    run: v.string(),
    names: v.array(v.string()),
    at: v.number(), // the page's `useTimeBucket()`
  },
  handler: async (
    ctx,
    { worker, run, names, at },
  ): Promise<(string | null)[]> => {
    if ((await ctx.auth.getUserIdentity()) === null) {
      throw new Error("not signed in");
    }
    const refs = names.map((name) => ({
      store: "outputs",
      key: `runs/${worker}/${run}/${name}`,
    }));
    return await objects.downloadUrls(ctx, refs, { at });
  },
});
