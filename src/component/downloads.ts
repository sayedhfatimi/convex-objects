import { v } from "convex/values";
import { filesOf } from "../providers/presets.js";
import { capabilityError } from "../providers/s3/errors.js";
import { contentDisposition } from "../providers/s3/ops.js";
import { encodeKey, resolveTarget } from "../providers/s3/target.js";
import {
  MAX_BATCH,
  type ObjectRef,
  type ObjectStatus,
  ObjectsError,
  type RuntimeConfig,
} from "../shared/types.js";
import { vObjectRef, vRuntimeConfig } from "../shared/validators.js";
import type { Doc } from "./_generated/dataModel.js";
import { type QueryCtx, query } from "./_generated/server.js";
import { appContext, type NamedStore, storeOf } from "./config.js";
import { requireForStore } from "./credentials.js";
import { resolveRef } from "./queries.js";

/**
 * Download links are signed for a five-minute time bucket (the signing
 * spike's): every call in one bucket signs the identical URL, so a query's
 * result is cacheable and a subscription doesn't churn.
 */
export const LINK_BUCKET_MS = 300_000;

/**
 * Rows that get a link: `ready` only. A `replacing` row (a replacement at an
 * app-chosen key, overwritten in place) gets none until its new version is
 * verified, deny by default: the key may already hold the new, unverified
 * bytes. A component key's replacement goes to a fresh key and its row stays
 * `ready`, serving the verified previous version, so it keeps its links.
 */
export const SERVED: ReadonlySet<ObjectStatus> = new Set(["ready"]);

export type DownloadOptions = {
  /**
   * Seconds; default the store's `linkTtl`. The link is signed for
   * `min(maxLinkTtl, ttl + 300)`, so past `maxLinkTtl − 300` the cap wins and
   * the link may be valid up to five minutes less than `ttl` from the end of
   * its bucket.
   */
  ttl?: number;
  filename?: string;
  disposition?: "inline" | "attachment";
  /**
   * The caller's coarse clock (ms), which picks the bucket; default the
   * query's clock. Clamped to within one bucket (5 min) of the query's own
   * clock, so a client shifts a link's validity by at most five minutes
   * either way (a skewed client clock is corrected to that bound): a link
   * stays valid at most `ttl` + 10 min from the server's clock.
   */
  at?: number;
};

const vDownloadOptions = {
  ttl: v.optional(v.number()),
  filename: v.optional(v.string()),
  disposition: v.optional(
    v.union(v.literal("inline"), v.literal("attachment")),
  ),
  at: v.optional(v.number()),
};

/**
 * The time a link is signed at: the start of the bucket `at` falls in, with
 * `at` first clamped into `[now − 5 min, now + 5 min]`. A ticking page's
 * query re-runs when its `at` changes, so `now` is current then and the
 * clamp never holds a long-open page back.
 */
export function signingTime(at: number | undefined, now: number): number {
  const clamped =
    at === undefined
      ? now
      : Math.min(now + LINK_BUCKET_MS, Math.max(now - LINK_BUCKET_MS, at));
  return bucketStart(clamped);
}

/** The start of the bucket `at` falls in. */
export function bucketStart(at: number): number {
  return Math.floor(at / LINK_BUCKET_MS) * LINK_BUCKET_MS;
}

/**
 * `X-Amz-Expires` for a requested lifetime: the bucket's length on top, so
 * the link is valid for at least `ttl` from any moment in its bucket, and
 * never past the provider's `maxLinkTtl`. A `ttl` at or over that limit is
 * capped to it, without the extension.
 */
export function linkExpires(ttl: number, maxLinkTtl: number): number {
  return Math.min(maxLinkTtl, ttl + LINK_BUCKET_MS / 1000);
}

/** The most ids one `fileUrls` call takes. */
const FILE_URLS_BATCH = 500;

/** A link for a key, or `null` when the store no longer holds the object (Convex storage). */
type Sign = (
  key: string,
  overrides: { filename?: string; disposition?: "inline" | "attachment" },
) => Promise<string | null>;

/**
 * Whether a download can be served from this store as asked: throws
 * `CAPABILITY` otherwise, for any registered row (ready or not), so the
 * mistake shows before the object is. Returns the response overrides to
 * sign. Without `responseOverrides`, an object whose own
 * `Content-Disposition` (set at upload) is exactly what was asked for is
 * served as is; anything else asked for throws.
 */
function overridesFor(
  store: NamedStore,
  row: Doc<"objects">,
  o: DownloadOptions,
): { filename?: string; disposition?: "inline" | "attachment" } {
  if (o.ttl !== undefined && !store.caps.expiringLinks) {
    throw capabilityError("expiringLinks", "a download link that expires");
  }
  if (o.filename === undefined && o.disposition === undefined) return {};
  if (store.caps.responseOverrides) {
    return {
      ...(o.filename === undefined ? {} : { filename: o.filename }),
      ...(o.disposition === undefined ? {} : { disposition: o.disposition }),
    };
  }
  const asked = contentDisposition(o.disposition ?? "attachment", o.filename);
  if (
    row.contentDisposition !== undefined &&
    row.contentDisposition === asked
  ) {
    return {};
  }
  throw capabilityError(
    "responseOverrides",
    row.contentDisposition === undefined
      ? "a download filename or disposition"
      : "a download filename or disposition other than the object's own Content-Disposition",
  );
}

/**
 * Signs download links for one store and tenant at `signedAt`. An S3 store's
 * credentials come from the caller's config through its credentials handle
 * (purpose `"download"`), once: every link the call signs shares the client
 * and its derived key. A Convex store returns its serving URL, which doesn't
 * expire, so asking for a `ttl` there throws (`overridesFor`). A ready row
 * whose Convex file is gone gets `null` for that ref, so one vanished file
 * doesn't fail a whole batch; any other error is rethrown. An app store's
 * serving URLs were read ahead, all of the call's at once (`appLinks`).
 */
async function signerFor(
  ctx: QueryCtx,
  config: RuntimeConfig,
  store: NamedStore,
  tenant: string | undefined,
  o: DownloadOptions & { signedAt: number },
  prefetched: Map<string, string | null> | undefined,
): Promise<Sign> {
  if (prefetched !== undefined) {
    return async (key) => prefetched.get(key) ?? null;
  }
  if (filesOf(store.config) === "app") {
    // Never signed with credentials: its links are the app's own URLs.
    throw new Error(
      `store "${store.name}" is on the app's storage: its links are read ahead, and none were`,
    );
  }
  const ttl = linkExpires(o.ttl ?? store.config.linkTtl, store.caps.maxLinkTtl);
  if (filesOf(store.config) === "component") {
    return async (key) => {
      try {
        return await store.adapter.presignGet({ storage: ctx.storage }, key, {
          ttl,
          signedAt: o.signedAt,
          ...(o.ttl === undefined ? {} : { requireExpiry: true }),
        });
      } catch (e) {
        if (e instanceof ObjectsError && e.data.code === "NOT_FOUND") {
          return null;
        }
        throw e;
      }
    };
  }
  const creds = await requireForStore(
    ctx,
    config,
    store.name,
    tenant,
    "download",
  );
  const target = resolveTarget(store.config, creds, store.name);
  return (key, overrides) =>
    store.adapter.presignGet({ target }, key, {
      ttl,
      signedAt: o.signedAt,
      ...overrides,
    });
}

/**
 * The serving URL of every key that may get a link in an app store (a
 * `ready` row with a key, in a store the caller's config declares), by
 * store and key: one `fileUrls` call per store and 500 keys, through the
 * handles the caller's config carries. `null` for a file that is gone.
 */
async function appLinks(
  ctx: QueryCtx,
  config: RuntimeConfig,
  rows: (Doc<"objects"> | null)[],
): Promise<Map<string, Map<string, string | null>>> {
  const keys = new Map<string, Set<string>>();
  for (const row of rows) {
    const declared = row === null ? undefined : config.stores[row.store];
    if (
      row === null ||
      declared === undefined ||
      filesOf(declared) !== "app" ||
      !SERVED.has(row.status) ||
      row.key === undefined
    ) {
      continue;
    }
    keys.set(row.store, (keys.get(row.store) ?? new Set()).add(row.key));
  }
  const links = new Map<string, Map<string, string | null>>();
  for (const [name, inStore] of keys) {
    const { app } = appContext(ctx, storeOf(config, name));
    const ids = [...inStore];
    const urls = new Map<string, string | null>();
    for (let i = 0; i < ids.length; i += FILE_URLS_BATCH) {
      const batch = ids.slice(i, i + FILE_URLS_BATCH);
      const got = (await app.runQuery(app.handles.fileUrls, {
        ids: batch,
      })) as (string | null)[];
      for (const [j, id] of batch.entries()) urls.set(id, got[j] ?? null);
    }
    links.set(name, urls);
  }
  return links;
}

/**
 * A link for each ref, in order. `null` for a ref that is unregistered (for
 * a key-form ref, within its tenant), whose row isn't `ready` (a
 * `replacing` row's new bytes are unverified), or whose row's store the
 * caller's config doesn't declare (a retired store, another `Objects` instance's store): `null` rather than an
 * error, because a ref the caller can't resolve with its own config and
 * credentials never gets a link.
 */
async function linksFor(
  ctx: QueryCtx,
  config: RuntimeConfig,
  refs: ObjectRef[],
  o: DownloadOptions,
): Promise<(string | null)[]> {
  if (o.ttl !== undefined && (!Number.isInteger(o.ttl) || o.ttl < 1)) {
    throw new Error(`link ttl must be a whole number of seconds, got ${o.ttl}`);
  }
  if (o.at !== undefined && !Number.isFinite(o.at)) {
    throw new Error(`at must be a time in ms, got ${o.at}`);
  }
  // A query's clock is frozen for its run, and a subscribed query isn't
  // re-run as time passes: `at` is how a long-open page moves on. It comes
  // from the client, so it is clamped to the query's own clock.
  const signedAt = signingTime(o.at, Date.now());
  const rows: (Doc<"objects"> | null)[] = [];
  for (const ref of refs) rows.push(await resolveRef(ctx, ref));
  // Every refusal before any app storage is asked for a URL.
  const stores = new Map<string, NamedStore>();
  const asked: (ReturnType<typeof overridesFor> | null)[] = [];
  for (const row of rows) {
    if (row === null || !config.stores[row.store]) {
      asked.push(null);
      continue;
    }
    let store = stores.get(row.store);
    if (!store) {
      store = storeOf(config, row.store);
      stores.set(row.store, store);
    }
    asked.push(overridesFor(store, row, o));
  }
  const prefetched = await appLinks(ctx, config, rows);
  const signers = new Map<string, Promise<Sign>>();
  const links: (string | null)[] = [];
  for (const [i, row] of rows.entries()) {
    const overrides = asked[i];
    const store = row === null ? undefined : stores.get(row.store);
    if (
      row === null ||
      store === undefined ||
      overrides === null ||
      overrides === undefined
    ) {
      links.push(null);
      continue;
    }
    if (!SERVED.has(row.status) || row.key === undefined) {
      links.push(null);
      continue;
    }
    const scope = JSON.stringify([row.store, row.tenant ?? null]);
    let signer = signers.get(scope);
    if (!signer) {
      signer = signerFor(
        ctx,
        config,
        store,
        row.tenant,
        { ...o, signedAt },
        prefetched.get(row.store),
      );
      signers.set(scope, signer);
    }
    links.push(await (await signer)(row.key, overrides));
  }
  return links;
}

/**
 * A signed GET for a `ready` object, by id or `{ store, key, tenant? }`;
 * `null` for anything else, including a `replacing` one (an app-chosen key
 * being overwritten: no link until its new version is verified). Signed for
 * the five-minute bucket `at` falls in (default the query's clock; `at` is
 * clamped to within five minutes of it) and valid for at least `ttl` from
 * any moment in it, unless `ttl` is within five minutes of `maxLinkTtl`.
 */
export const url = query({
  args: { config: vRuntimeConfig, ref: vObjectRef, ...vDownloadOptions },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { config, ref, ...o }) => {
    const [link] = await linksFor(ctx, config, [ref as ObjectRef], o);
    return link ?? null;
  },
});

/** As `url`, for at most 500 refs (a query's 1 s limit), with `null` in place for each one that gets no link. */
export const urls = query({
  args: {
    config: vRuntimeConfig,
    refs: v.array(vObjectRef),
    ...vDownloadOptions,
  },
  returns: v.array(v.union(v.null(), v.string())),
  handler: async (ctx, { config, refs, ...o }) => {
    if (refs.length > MAX_BATCH) {
      throw new Error(
        `downloadUrls takes at most ${MAX_BATCH} refs in a query, got ${refs.length}: call it from an action to split a longer list`,
      );
    }
    return await linksFor(ctx, config, refs as ObjectRef[], o);
  },
});

/**
 * The stable, unsigned URL of a `ready` object on a store
 * with `publicBaseUrl`: the base plus the encoded key. `null` for anything
 * that gets no link (as `url`); `CAPABILITY publicUrls` for a registered
 * row in a store without a public base URL.
 */
export const publicUrl = query({
  args: { config: vRuntimeConfig, ref: vObjectRef },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { config, ref }) => {
    const row = await resolveRef(ctx, ref as ObjectRef);
    if (row === null || !config.stores[row.store]) return null;
    const store = storeOf(config, row.store);
    const base = store.config.publicBaseUrl;
    if (base === undefined || !store.caps.publicUrls) {
      throw capabilityError("publicUrls", "a public URL (publicBaseUrl)");
    }
    if (!SERVED.has(row.status) || row.key === undefined) return null;
    return `${base.replace(/\/+$/, "")}/${encodeKey(row.key)}`;
  },
});
