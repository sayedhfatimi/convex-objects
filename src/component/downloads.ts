import { v } from "convex/values";
import { adapterKindOf } from "../providers/presets.js";
import { capabilityError } from "../providers/s3/errors.js";
import { contentDisposition } from "../providers/s3/ops.js";
import { encodeKey, resolveTarget } from "../providers/s3/target.js";
import {
  MAX_BATCH,
  type ObjectRef,
  type ObjectStatus,
  type RuntimeConfig,
} from "../shared/types.js";
import { vObjectRef, vRuntimeConfig } from "../shared/validators.js";
import type { Doc } from "./_generated/dataModel.js";
import { type QueryCtx, query } from "./_generated/server.js";
import { type NamedStore, storeOf } from "./config.js";
import { requireForStore } from "./credentials.js";
import { resolveRef } from "./queries.js";

/**
 * Download links are signed for a five-minute time bucket (the signing
 * spike's): every call in one bucket signs the identical URL, so a query's
 * result is cacheable and a subscription doesn't churn.
 */
export const LINK_BUCKET_MS = 300_000;

/** Rows that serve bytes: a `replacing` row still serves its old version, at its own `key`. */
const SERVED: ReadonlySet<ObjectStatus> = new Set(["ready", "replacing"]);

export type DownloadOptions = {
  /** Seconds; default the store's `linkTtl`, capped at the provider's `maxLinkTtl`. */
  ttl?: number;
  filename?: string;
  disposition?: "inline" | "attachment";
  /** The caller's coarse clock (ms), which picks the bucket; default the query's clock. */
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

type Sign = (
  key: string,
  overrides: { filename?: string; disposition?: "inline" | "attachment" },
) => Promise<string>;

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
 * expire, so asking for a `ttl` there throws (`overridesFor`).
 */
async function signerFor(
  ctx: QueryCtx,
  config: RuntimeConfig,
  store: NamedStore,
  tenant: string | undefined,
  o: DownloadOptions & { signedAt: number },
): Promise<Sign> {
  const ttl = linkExpires(o.ttl ?? store.config.linkTtl, store.caps.maxLinkTtl);
  if (adapterKindOf(store.config) === "convex") {
    return (key) =>
      store.adapter.presignGet({ storage: ctx.storage }, key, {
        ttl,
        signedAt: o.signedAt,
        ...(o.ttl === undefined ? {} : { requireExpiry: true }),
      });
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
 * A link for each ref, in order. `null` for a ref that is unregistered (for
 * a key-form ref, within its tenant), whose row isn't `ready` or
 * `replacing`, or whose row's store the caller's config doesn't declare (a
 * retired store, another `Objects` instance's store): `null` rather than an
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
  // re-run as time passes: `at` is how a long-open page moves on.
  const signedAt = bucketStart(o.at ?? Date.now());
  const stores = new Map<string, NamedStore>();
  const signers = new Map<string, Promise<Sign>>();
  const links: (string | null)[] = [];
  for (const ref of refs) {
    const row = await resolveRef(ctx, ref);
    if (row === null || !config.stores[row.store]) {
      links.push(null);
      continue;
    }
    let store = stores.get(row.store);
    if (!store) {
      store = storeOf(config, row.store);
      stores.set(row.store, store);
    }
    const overrides = overridesFor(store, row, o);
    if (!SERVED.has(row.status) || row.key === undefined) {
      links.push(null);
      continue;
    }
    const scope = JSON.stringify([row.store, row.tenant ?? null]);
    let signer = signers.get(scope);
    if (!signer) {
      signer = signerFor(ctx, config, store, row.tenant, { ...o, signedAt });
      signers.set(scope, signer);
    }
    links.push(await (await signer)(row.key, overrides));
  }
  return links;
}

/**
 * A signed GET for a `ready` object (or a `replacing` one's old version),
 * by id or `{ store, key, tenant? }`; `null` for anything else. Signed for
 * the five-minute bucket `at` falls in (default the query's clock) and valid
 * for at least `ttl` from any moment in it.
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
 * The stable, unsigned URL of a `ready` (or `replacing`) object on a store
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
