import type { S3Credentials, StoreConfig } from "../../shared/types.js";
import { PRESETS } from "../presets.js";

export type S3Target = {
  endpoint: string;
  bucket: string;
  region: string;
  addressing: "path" | "virtual";
  credentials: S3Credentials;
};

/**
 * Where a store lives. The credentials' `endpoint`/`bucket`/`region` override the
 * store's (per-tenant buckets). `name` only labels config errors.
 */
export function resolveTarget(
  store: StoreConfig,
  creds: S3Credentials,
  name = "?",
): S3Target {
  if (store.provider === "convex" || store.provider === "app") {
    throw new Error(
      `store ${name}: provider ${store.provider} has no S3 target`,
    );
  }
  const preset = PRESETS[store.provider];
  const fail = (what: string): never => {
    throw new Error(
      `store ${name}: ${what} is required for provider ${store.provider}`,
    );
  };

  const bucket = creds.bucket ?? store.bucket ?? fail("bucket");
  const region =
    creds.region ?? store.region ?? preset.regionDefault ?? fail("region");

  let endpoint = creds.endpoint ?? store.endpoint;
  if (!endpoint) {
    if (!preset.endpoint) fail("endpoint");
    if (preset.requiresAccountId && !store.accountId) fail("accountId");
    endpoint = preset.endpoint?.({ ...store, region });
  }
  if (!endpoint) fail("endpoint");

  return {
    endpoint: (endpoint as string).replace(/\/+$/, ""),
    bucket,
    region,
    addressing: store.addressing ?? preset.addressing,
    credentials: creds,
  };
}

/** A key as a URL path: each segment encoded, `/` kept. */
export const encodeKey = (key: string) =>
  key.split("/").map(encodeURIComponent).join("/");

/** The URL of a key (each segment encoded, `/` kept), with an optional query. */
export function objectUrl(
  t: S3Target,
  key: string,
  query?: Record<string, string>,
): string {
  const base = new URL(t.endpoint);
  const path = encodeKey(key);
  const origin =
    t.addressing === "virtual"
      ? `${base.protocol}//${t.bucket}.${base.host}`
      : `${base.protocol}//${base.host}`;
  const prefix =
    t.addressing === "virtual" ? "" : `/${encodeURIComponent(t.bucket)}`;
  const qs = query
    ? Object.entries(query)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join("&")
    : "";
  return `${origin}${prefix}/${path}${qs ? `?${qs}` : ""}`;
}
