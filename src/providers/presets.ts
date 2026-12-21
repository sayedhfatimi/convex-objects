import type {
  Capabilities,
  ProviderName,
  StoreConfig,
} from "../shared/types.js";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const WEEK = 604_800;

export type Preset = {
  /** Absent when the store must say where it lives (`endpoint` required). */
  endpoint?: (s: StoreConfig) => string;
  /** The endpoint is built from `accountId`, which the store must then carry. */
  requiresAccountId?: boolean;
  regionDefault?: string;
  addressing: "path" | "virtual";
  capabilities: Capabilities;
  /** True once the live probe (Task 15/16) has passed for this provider. */
  verified: boolean;
};

const multipart = (equalParts = false): Capabilities["multipart"] => ({
  minPart: 5 * MiB,
  maxPart: 5 * GiB,
  maxParts: 10_000,
  equalParts,
});

/** Every capability on: the S3 reference set, also the fake adapter's default. */
export const FULL_CAPABILITIES: Capabilities = {
  list: true,
  multipart: multipart(),
  maxSinglePut: 5 * GiB,
  maxLinkTtl: WEEK,
  expiringLinks: true,
  appKeys: true,
  publicUrls: true,
  serverSideCopy: true,
  uploadPartCopy: true,
  batchDelete: true,
  signedContentType: true,
  responseOverrides: true,
  corsReadable: true,
  storedHeaders: true,
  signedContentLength: true,
  conditionalPut: true,
};

/** Documented to work on every S3-compatible store; the rest is unproven until probed. */
const baseline: Capabilities = {
  ...FULL_CAPABILITIES,
  serverSideCopy: true,
  uploadPartCopy: false,
  signedContentType: false,
  responseOverrides: false,
  corsReadable: false,
  signedContentLength: false,
  conditionalPut: false,
};

/**
 * Stores that enforce every SigV4 signed header, so a signed `content-length`
 * holds; `If-None-Match: *` on PUT is documented only for S3 and R2.
 */
const signedHeadersOnly = { signedContentLength: true, conditionalPut: false };

export const PRESETS: Record<
  Exclude<ProviderName, "convex" | "app">,
  Preset
> = {
  s3: {
    endpoint: (s) => `https://s3.${s.region}.amazonaws.com`,
    addressing: "virtual",
    capabilities: FULL_CAPABILITIES,
    // Every live probe passed on a real bucket (docs/verified-live.md,
    // 2026-12-09), and the provider suite proved each capability claimed.
    verified: true,
  },
  r2: {
    endpoint: (s) =>
      s.jurisdiction
        ? `https://${s.accountId}.${s.jurisdiction}.r2.cloudflarestorage.com`
        : `https://${s.accountId}.r2.cloudflarestorage.com`,
    requiresAccountId: true,
    regionDefault: "auto",
    addressing: "path",
    capabilities: {
      ...FULL_CAPABILITIES,
      multipart: multipart(true),
      maxSinglePut: 5 * GiB - 5 * MiB,
    },
    // Every live probe passed (docs/verified-live.md, 2026-12-09) and the
    // provider suite proved each capability claimed; the bucket check,
    // red at first on the object token's CORS read, passed its live
    // re-run after the fix.
    verified: true,
  },
  b2: {
    endpoint: (s) => `https://s3.${s.region}.backblazeb2.com`,
    addressing: "path",
    capabilities: {
      ...FULL_CAPABILITIES,
      ...signedHeadersOnly,
      corsReadable: false,
      responseOverrides: false,
    },
    // Every live probe passed on a real bucket (docs/verified-live.md,
    // 2026-12-09), and the provider suite proved each capability claimed.
    verified: true,
  },
  minio: {
    regionDefault: "us-east-1",
    addressing: "path",
    // Probed (s3.integration.test.ts): a body of another length than the
    // signed one is refused 403, a second conditional PUT 412.
    capabilities: FULL_CAPABILITIES,
    // The provider suite and the component end to end pass against MinIO
    // in CI on every PR (the `integration` job), and the `backend` job's
    // probes use it; browser uploads were checked on the example app.
    verified: true,
  },
  maxio: {
    regionDefault: "us-east-1",
    addressing: "path",
    capabilities: {
      ...FULL_CAPABILITIES,
      signedContentType: false,
      responseOverrides: false,
      storedHeaders: false,
      // Probed: MaxIO answers 403 to a presigned PUT signing any header but
      // `host`, so neither can be signed.
      signedContentLength: false,
      conditionalPut: false,
    },
    // Experimental: server-side operations pass the same CI suites as
    // MinIO, but MaxIO answers a browser upload's CORS preflight with 403,
    // so browser uploads are unverified.
    verified: false,
  },
  spaces: {
    endpoint: (s) => `https://${s.region}.digitaloceanspaces.com`,
    addressing: "virtual",
    capabilities: { ...baseline, ...signedHeadersOnly },
    verified: false,
  },
  wasabi: {
    endpoint: (s) => `https://s3.${s.region}.wasabisys.com`,
    addressing: "virtual",
    capabilities: { ...baseline, ...signedHeadersOnly },
    verified: false,
  },
  railway: {
    regionDefault: "auto",
    addressing: "virtual",
    capabilities: baseline,
    verified: false,
  },
  gcs: {
    endpoint: () => "https://storage.googleapis.com",
    regionDefault: "auto",
    addressing: "path",
    capabilities: {
      ...FULL_CAPABILITIES,
      ...signedHeadersOnly,
      batchDelete: false,
      uploadPartCopy: false,
    },
    verified: false,
  },
  custom: {
    regionDefault: "us-east-1",
    addressing: "path",
    capabilities: {
      ...baseline,
      multipart: false,
      serverSideCopy: false,
      batchDelete: false,
    },
    verified: false,
  },
};

/** Convex file storage: no keys, no listing, no multipart, links do not expire. */
export const CONVEX_CAPABILITIES: Capabilities = {
  list: false,
  multipart: false,
  // Unproven placeholder: the installed convex 1.51.1 types and docs state no
  // upload-URL size limit (the spike streamed 200 MiB fine), and the live
  // probes didn't push it. Supported regardless (docs/verified-live.md).
  maxSinglePut: 2 * GiB,
  maxLinkTtl: WEEK,
  expiringLinks: false,
  appKeys: false,
  publicUrls: false,
  serverSideCopy: false,
  uploadPartCopy: false,
  batchDelete: false,
  signedContentType: false,
  responseOverrides: false,
  corsReadable: false,
  storedHeaders: false,
  signedContentLength: false,
  conditionalPut: false,
};

/**
 * The app's own Convex file storage: as `convex`, and the app can list its
 * files (`filePage`) and delete several at once (`deleteFiles`).
 */
export const APP_CAPABILITIES: Capabilities = {
  ...CONVEX_CAPABILITIES,
  list: true,
  batchDelete: true,
};

/** The preset's capabilities with the store's override applied; only `custom` may override. */
export function capabilitiesOf(store: StoreConfig): Capabilities {
  if (store.capabilities && store.provider !== "custom") {
    throw new Error(
      `capabilities override is only allowed for provider custom, not ${store.provider}`,
    );
  }
  if (store.provider === "convex") return CONVEX_CAPABILITIES;
  if (store.provider === "app") return APP_CAPABILITIES;
  return { ...PRESETS[store.provider].capabilities, ...store.capabilities };
}

/**
 * Which adapter serves a store: the component's own Convex file storage and
 * the app's each have their own, everything else speaks S3.
 */
export function adapterKindOf(store: StoreConfig): "s3" | "convex" | "app" {
  if (store.provider === "convex") return "convex";
  return store.provider === "app" ? "app" : "s3";
}

/**
 * Whose files a store's keys name: an S3 bucket's objects, the component's
 * own Convex file storage, or the app's. The keys of both Convex kinds are
 * storage ids; only `component` stores are in the component's own storage
 * (the orphan sweep, `ctx.storage`).
 */
export function filesOf(store: StoreConfig): "s3" | "component" | "app" {
  const kind = adapterKindOf(store);
  return kind === "convex" ? "component" : kind;
}
