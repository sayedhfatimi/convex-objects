/**
 * An ETag without `W/`. A proxy that recodes a reply weakens its ETag, and
 * an object 0.3.2 registered from such a reply holds that weakened form of
 * the strong ETag a HEAD reads now.
 */
export const unweakened = (etag: string): string =>
  etag.trim().replace(/^W\//, "");
