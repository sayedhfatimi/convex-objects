import {
  type Capabilities,
  capabilityError,
  ObjectsError,
  type StoreConfig,
} from "./types.js";

/**
 * The upload rules a store's config alone decides: limits, declared types,
 * single PUT or multipart, plain links. The component checks each upload
 * against them, and the client checks a long `uploadLinks` list against
 * them before it splits the list (`checkLinkItems`).
 */

/**
 * What the rules read of a store: its name, config and capabilities, and
 * whether its adapter hands out upload URLs (Convex storage) instead of
 * signing PUTs. A component `NamedStore` is one.
 */
export type RuleStore = {
  name: string;
  config: StoreConfig;
  caps: Capabilities;
  adapter: { uploadUrl?: unknown };
};

/** Thrown for a missing `contentType` without `plainPut`. */
export const NO_TYPE = "contentType is required unless plainPut is set";

/** The longest declared content type taken, parameters included. */
export const MAX_CONTENT_TYPE = 255;

/** Whether a content type is within `MAX_CONTENT_TYPE` characters. */
export const typeLengthOk = (contentType: string) =>
  contentType.length <= MAX_CONTENT_TYPE;

/** Throws `TYPE_REFUSED` for a declared content type over `MAX_CONTENT_TYPE` characters. */
export function checkTypeLength(contentType: string): void {
  if (!typeLengthOk(contentType)) {
    throw new ObjectsError(
      "TYPE_REFUSED",
      `a content type is at most ${MAX_CONTENT_TYPE} characters, got ${contentType.length}`,
    );
  }
}

/** The lower-cased type without parameters: `Image/PNG; q=1` is `image/png`. */
export const essence = (contentType: string) =>
  (contentType.split(";")[0] ?? "").trim().toLowerCase();

export function checkSize(store: RuleStore, size: number | undefined): void {
  if (size === undefined) return;
  if (!Number.isInteger(size) || size < 0) {
    throw new Error(`size must be a whole number of bytes, got ${size}`);
  }
  const max = store.config.maxSize;
  if (max !== undefined && size > max) {
    throw new ObjectsError(
      "TOO_LARGE",
      `${size} bytes is over store "${store.name}"'s limit of ${max}`,
    );
  }
}

/**
 * Throws `TYPE_REFUSED` for an upload that declares no type (`plainPut`) to a
 * store with `accept`: a type that can't be checked can't be accepted.
 */
export function checkNoType(store: RuleStore): void {
  if (store.config.accept !== undefined) {
    throw new ObjectsError(
      "TYPE_REFUSED",
      `store "${store.name}" accepts only ${store.config.accept.join(", ")}, so an upload needs a declared content type`,
    );
  }
}

/** Whether a content type's essence has the `type/subtype` shape. */
export const typeShapeOk = (contentType: string) =>
  /^[^\s/]+\/[^\s/]+$/.test(essence(contentType));

/** Whether a content type passes the length cap and the shape check a declared one does. */
export const validContentType = (contentType: string) =>
  typeLengthOk(contentType) && typeShapeOk(contentType);

export function checkType(store: RuleStore, contentType: string): void {
  checkTypeLength(contentType);
  const type = essence(contentType);
  if (!typeShapeOk(contentType)) {
    throw new ObjectsError(
      "TYPE_REFUSED",
      `"${contentType}" is not a content type`,
    );
  }
  const accept = store.config.accept;
  if (accept === undefined) return;
  const ok = accept.some((pattern) => {
    const p = essence(pattern);
    if (p === "*" || p === "*/*") return true;
    return p.endsWith("/*") ? type.startsWith(p.slice(0, -1)) : p === type;
  });
  if (!ok) {
    throw new ObjectsError(
      "TYPE_REFUSED",
      `store "${store.name}" does not accept ${type} (accepts ${accept.join(", ")})`,
    );
  }
}

/**
 * Throws unless `size` fits one signed PUT. Multipart is decided by the
 * store's threshold, or forced past the provider's single-PUT limit; it needs
 * a provider call to start, so it can't begin in a transaction.
 */
export function checkSinglePut(
  store: RuleStore,
  size: number | undefined,
): void {
  if (size === undefined) return;
  const { multipart, maxSinglePut } = store.caps;
  const overSingle = size > maxSinglePut;
  if (store.adapter.uploadUrl) {
    // Convex storage takes one upload of any size up to its limit: no
    // threshold, and nothing to split into above it.
    if (overSingle) {
      throw new ObjectsError(
        "TOO_LARGE",
        `${size} bytes is over store "${store.name}"'s single-upload limit of ${maxSinglePut}`,
      );
    }
    return;
  }
  if (
    !overSingle &&
    (multipart === false || size < store.config.multipartThreshold)
  ) {
    return;
  }
  if (multipart === false) {
    throw capabilityError(
      "multipart",
      `an upload of ${size} bytes (over the single-PUT limit)`,
    );
  }
  throw new ObjectsError(
    "CAPABILITY",
    "multipart uploads start from an action",
    "multipart",
  );
}

/** An upload of `size` bytes to `store` goes multipart: an S3 store past its threshold or its single-PUT limit. */
export function needsMultipart(store: RuleStore, size: number): boolean {
  return (
    !store.adapter.uploadUrl &&
    store.caps.multipart !== false &&
    (size >= store.config.multipartThreshold || size > store.caps.maxSinglePut)
  );
}

/**
 * Throws `CAPABILITY plainPut` unless the store can give a plain link (one
 * that signs only `host`) for this upload: not one that sets `Cache-Control`
 * or is `immutable` (the object's headers or key must be pinned by a signed
 * link), not one with its own `Content-Disposition`, and one that fits a
 * single PUT (on a store without multipart, anything up to `maxSinglePut`). Convex storage's upload URL is always plain, so it passes.
 * Run before `checkSinglePut`, so a multipart-sized upload names `plainPut`.
 */
export function checkPlainPut(
  store: RuleStore,
  size: number | undefined,
  contentDisposition?: string,
): void {
  if (store.adapter.uploadUrl) return;
  if (store.config.cacheControl !== undefined) {
    throw capabilityError(
      "plainPut",
      "a plain upload link to a store that sets Cache-Control",
    );
  }
  if (store.config.immutable) {
    throw capabilityError(
      "plainPut",
      "a plain upload link to an immutable store",
    );
  }
  if (contentDisposition !== undefined) {
    throw capabilityError(
      "plainPut",
      "a plain upload link with its own Content-Disposition",
    );
  }
  if (
    size !== undefined &&
    (size > store.caps.maxSinglePut || needsMultipart(store, size))
  ) {
    throw capabilityError(
      "plainPut",
      `a plain upload link for ${size} bytes (it needs a multipart upload)`,
    );
  }
}
