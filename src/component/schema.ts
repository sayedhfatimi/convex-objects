import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  vObjectOrigin,
  vObjectStatus,
  vRuntimeConfig,
} from "../shared/validators.js";

export default defineSchema({
  /**
   * The register: one row per object, from the moment its upload is created.
   * `key` is absent only on a Convex-storage row whose file is not stored yet
   * (Convex chooses the storage id). Credentials and Convex serving URLs are
   * never stored here.
   */
  objects: defineTable({
    store: v.string(),
    key: v.optional(v.string()),
    tenant: v.optional(v.string()),
    owner: v.string(),
    status: vObjectStatus,
    /** The real size, known once the object is verified. */
    size: v.optional(v.number()),
    /** The size the uploader declared, checked against `size` on verification. */
    declaredSize: v.optional(v.number()),
    contentType: v.optional(v.string()),
    etag: v.optional(v.string()),
    cacheControl: v.optional(v.string()),
    contentDisposition: v.optional(v.string()),
    metadata: v.optional(v.record(v.string(), v.any())),
    origin: vObjectOrigin,
    /**
     * The hash of the config the row was created under: its store's limits,
     * quota and hooks are read from that config (`configForRow`), never from
     * whichever config is newest.
     */
    configHash: v.string(),
    createdAt: v.number(),
    readyAt: v.optional(v.number()),
    pendingExpiresAt: v.optional(v.number()),
    /** The open multipart upload's id, while one is open. */
    uploadId: v.optional(v.string()),
    /**
     * When the component last signed a single-PUT link to `key`: until the
     * store's `uploadTtl` after it, a deleted key may be written again, so
     * it is cleaned once more then.
     */
    linkIssuedAt: v.optional(v.number()),
    expiresAt: v.optional(v.number()),
    deletedAt: v.optional(v.number()),
    failure: v.optional(v.string()),
    completedBy: v.optional(v.union(v.literal("app"), v.literal("sweep"))),
    /** The `verify` pool's job for this upload, while one is queued or ran. */
    verifyWorkId: v.optional(v.string()),
    /**
     * The component chose the key (`keyPrefix + id`, or a Convex storage id):
     * a replace writes the new version to a fresh key. Absent, the app chose
     * it, and a replace overwrites in place.
     */
    componentKey: v.optional(v.boolean()),
    /**
     * A replace in progress: the new version's details until it is verified.
     * `key` is the key it is written to (the row's own for an app key, a
     * fresh one for a component key; a Convex one is known on completion).
     */
    replacing: v.optional(
      v.object({
        key: v.optional(v.string()),
        declaredSize: v.optional(v.number()),
        contentType: v.optional(v.string()),
        uploadId: v.optional(v.string()),
        /** The `expiresAt` the new version takes, if the replace set one. */
        expiresAt: v.optional(v.number()),
        startedAt: v.number(),
        pendingExpiresAt: v.number(),
        /** Tells this replacement from one that superseded it at the same key. */
        attempt: v.optional(v.string()),
        /** A multipart replacement, and whether its parts were joined. */
        multipart: v.optional(v.boolean()),
        joined: v.optional(v.boolean()),
        /**
         * A verification ran out of retries around the join, so whether the
         * parts were joined is unknown: the sweep finds out.
         */
        joinUnknown: v.optional(v.boolean()),
        /** When its single-PUT link was signed (as the row's `linkIssuedAt`). */
        linkIssuedAt: v.optional(v.number()),
        completedBy: v.optional(v.union(v.literal("app"), v.literal("sweep"))),
      }),
    ),
    /**
     * Keys this row no longer points at whose bytes still await a provider
     * delete: a component key's previous version after a replace, an
     * abandoned replacement's key (its open multipart aborted), and keys an
     * upload link may still write to after a delete. A stray with `after`
     * waits until then, when the link that could write it has expired; its
     * `bytes` stay reserved in the quota until it is cleaned.
     */
    strays: v.optional(
      v.array(
        v.object({
          key: v.string(),
          uploadId: v.optional(v.string()),
          after: v.optional(v.number()),
          /** Quota bytes still reserved for what the link may upload. */
          bytes: v.optional(v.number()),
          /**
           * An abandoned multipart's start, at the latest: an object at the
           * key written since shows the upload was joined there.
           */
          startedAt: v.optional(v.number()),
        }),
      ),
    ),
    /** When a tombstone or a cleaned-up failure is purged from the register. */
    purgeAt: v.optional(v.number()),
  })
    // Point lookups and prefix ranges; the few rows per key (a live one plus
    // tombstones and failures) are filtered by status after the read.
    .index("by_store_key", ["store", "key"])
    .index("by_owner", ["tenant", "owner", "store"])
    .index("by_store_status", ["store", "status"])
    // `verify.finished` finds the row its job verified.
    .index("by_verifyWorkId", ["verifyWorkId"])
    // An open replacement holds its key too: no other upload may take it.
    .index("by_store_replacing_key", ["store", "replacing.key"]),

  /**
   * One row per key a row's `strays` still owe a provider delete (kept in
   * step by `syncStrayKeys`): while one is here, nobody may take the key
   * (`keyHeld`), so a delete never removes a newer owner's bytes.
   */
  strayKeys: defineTable({
    store: v.string(),
    key: v.string(),
    object: v.id("objects"),
  })
    .index("by_store_key", ["store", "key"])
    .index("by_object", ["object"]),

  /** Quota totals, pending uploads included; only stores with a quota have rows. */
  usage: defineTable({
    store: v.string(),
    scope: v.union(v.literal("owner"), v.literal("tenant")),
    tenant: v.optional(v.string()),
    owner: v.optional(v.string()),
    bytes: v.number(),
    count: v.number(),
  }).index("by_scope", ["store", "scope", "tenant", "owner"]),

  /** Every distinct config the app has passed; the newest is the current one. */
  config: defineTable({
    hash: v.string(),
    config: vRuntimeConfig,
    updatedAt: v.number(),
  })
    .index("by_hash", ["hash"])
    .index("by_updatedAt", ["updatedAt"]),
});
