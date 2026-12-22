import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  vJobItemStatus,
  vJobKind,
  vJobProgress,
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
    /** The upload's link was signed plain (`plainPut`): a re-signed link is too. */
    plainLink: v.optional(v.literal(true)),
    expiresAt: v.optional(v.number()),
    deletedAt: v.optional(v.number()),
    failure: v.optional(v.string()),
    /** `forget` made this tombstone: the file stays where it is. */
    forgotten: v.optional(v.literal(true)),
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
        /**
         * `key` is an app store's storage id a caller named
         * (`completeUpload`), not yet verified: it may be any file of the
         * app's, so the component never deletes it (`namedByCaller`).
         */
        callerNamed: v.optional(v.literal(true)),
        /**
         * Opened by a server-side `put` (`openReplacement`'s `server` mode):
         * the component writes it and settles it (`settlePut`, `failPut`, or
         * the sweep should its action die), so `completeUpload` refuses it.
         */
        server: v.optional(v.literal(true)),
      }),
    ),
    /**
     * A content type change in progress: queued or running on the `verify`
     * pool (`objects.retype`), until its `onComplete` (`retypeFinished`)
     * clears it, whether the change succeeded, failed or was canceled.
     * Meanwhile another type change, a replace and the start of a copy or
     * move are refused (`NOT_READY`), and so is a restore, when it starts
     * and again when it opens its write (`openRestore`), so a change made in
     * between fails it before a byte is written; a metadata-only update is
     * not. A change that completes during a copy, move or restore fails it
     * too: they pin the type they began with (`sourceUnchanged`,
     * `openRestore`).
     */
    retyping: v.optional(
      v.object({
        /** The type being written. */
        contentType: v.string(),
        /** The pool's job, so only its own completion clears the marker. */
        workId: v.string(),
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
    /**
     * The row a move left at the old store and key, being deleted: the
     * object (this id) it was moved to. The app never sees such a row (not
     * by id, key or owner); it is purged once its strays are cleaned.
     */
    movedTo: v.optional(v.id("objects")),
  })
    // Point lookups and prefix ranges; the few rows per key (a live one plus
    // tombstones and failures) are filtered by status after the read.
    .index("by_store_key", ["store", "key"])
    // `listPrefix`: one tenant's keys under a prefix, in key order.
    .index("by_store_tenant_key", ["store", "tenant", "key"])
    .index("by_owner", ["tenant", "owner", "store"])
    .index("by_store_status", ["store", "status"])
    // `verify.finished` finds the row its job verified.
    .index("by_verifyWorkId", ["verifyWorkId"])
    // An open replacement holds its key too: no other upload may take it.
    .index("by_store_replacing_key", ["store", "replacing.key"])
    // The earliest open replacement, for adoption's in-flight skip on app stores.
    .index("by_store_replacing_started", ["store", "replacing.startedAt"]),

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

  /**
   * Keys whose bytes the component deleted lately, one entry per key (the
   * latest clean). An adoption's listing taken before `cleanedAt` may still
   * show those bytes, so it never adopts such a key, whether or not a row
   * is left at it (a purged tombstone, a move's leftover, a cleaned stray,
   * a discarded upload). Entries are swept an hour on (`cleaned.ts`).
   */
  cleanedKeys: defineTable({
    store: v.string(),
    key: v.string(),
    cleanedAt: v.number(),
  })
    .index("by_store_key", ["store", "key"])
    .index("by_cleanedAt", ["cleanedAt"]),

  /**
   * Keys of an `immutable` store whose last row has left the register (a
   * purged tombstone, failure or move's leftover, a discarded upload): an
   * immutable key is never reused, so they stay taken for good
   * (`checkAppKey`, adoption's `keyState`). Never read to decide whose bytes
   * a delete may remove (`keyHeld`, `rowsAtKey`).
   */
  retiredKeys: defineTable({
    store: v.string(),
    key: v.string(),
    retiredAt: v.number(),
  }).index("by_store_key", ["store", "key"]),

  /** At most one row: the `cleanedKeys` sweep is scheduled, for `at`. */
  cleanedKeysSweep: defineTable({ at: v.number() }),

  /**
   * At most one row: the orphan sweep over this component's Convex file
   * storage (`orphans.ts`). Every file stored at or before `checkedThrough`
   * (its `_creationTime`) was checked once; the next run is scheduled for
   * `at`, absent while the sweep is stopped (nothing left to check).
   * Present once anything was first written to Convex storage.
   */
  storageSweep: defineTable({
    checkedThrough: v.number(),
    at: v.optional(v.number()),
  }),

  /** Quota totals, pending uploads included; only stores with a quota have rows. */
  usage: defineTable({
    store: v.string(),
    scope: v.union(v.literal("owner"), v.literal("tenant")),
    tenant: v.optional(v.string()),
    owner: v.optional(v.string()),
    bytes: v.number(),
    count: v.number(),
  }).index("by_scope", ["store", "scope", "tenant", "owner"]),

  /**
   * Background jobs (copies, moves, URL transfers, adoption and
   * reconciliation, prefix deletes). `params` are the job's own arguments,
   * by kind. A URL transfer's URL and headers (a write capability someone
   * else signed) are never stored: they are only arguments of the action
   * that runs it. Never a credential.
   */
  jobs: defineTable({
    kind: vJobKind,
    status: v.union(
      v.literal("running"),
      v.literal("done"),
      v.literal("failed"),
    ),
    params: v.any(),
    /** The config the job was started under: every step reads its stores from it. */
    configHash: v.string(),
    progress: vJobProgress,
    /**
     * The next page of a paged job's enumeration (adoption: of the
     * provider's listing); absent once every page is read.
     */
    cursor: v.optional(v.string()),
    /** Adoption: the last register key its merge with the listing has passed. */
    after: v.optional(v.string()),
    /**
     * Adoption on an app store: `"list"` while the listing is read, then
     * `"missing"` while the register is checked for files that are gone.
     * Absent means `"list"`.
     */
    phase: v.optional(v.union(v.literal("list"), v.literal("missing"))),
    /** A prefix delete has read its whole register range. */
    scanned: v.optional(v.boolean()),
    error: v.optional(v.string()),
    createdAt: v.number(),
    finishedAt: v.optional(v.number()),
  }),

  /** One object of a job, with what its transfer has done so far (so a failed step resumes). */
  jobItems: defineTable({
    jobId: v.id("jobs"),
    /** The object the item is about: the source of a copy or move, the restored or created object. */
    objectId: v.optional(v.id("objects")),
    /** The source key (the created object's key for `createFromUrl`; empty until Convex chooses it). */
    key: v.string(),
    status: vJobItemStatus,
    /** A multipart transfer's upload, the next part to send and every part's etag so far. */
    uploadId: v.optional(v.string()),
    nextPart: v.optional(v.number()),
    etags: v.array(v.string()),
    bytesDone: v.number(),
    error: v.optional(v.string()),
    /** The source's store and etag when the item began: a move repoints only an unchanged source. */
    srcStore: v.optional(v.string()),
    srcEtag: v.optional(v.string()),
    /**
     * The source's content type when the item began (`null`: it had none):
     * a copy or move finishes only from a source still of this type. Items
     * begun before it was recorded compare with the destination's type.
     */
    srcType: v.optional(v.union(v.string(), v.null())),
    /** The bytes to transfer. */
    size: v.optional(v.number()),
    /** The destination row (a copy's new object, or a move's until it is repointed) and key. */
    destId: v.optional(v.id("objects")),
    destKey: v.optional(v.string()),
    /** How the bytes move, chosen on the first step (`transfer.ts`). */
    method: v.optional(
      v.union(
        v.literal("server"),
        v.literal("partCopy"),
        v.literal("stream"),
        v.literal("multipart"),
      ),
    ),
    partSize: v.optional(v.number()),
    /** A restore's replacement attempt (`objects.replacing.attempt`), so a failure settles only its own. */
    attempt: v.optional(v.string()),
    /** A restore's write was started: the key may hold its bytes. */
    written: v.optional(v.boolean()),
  })
    .index("by_job_status", ["jobId", "status"])
    // A prefix copy or move takes each object once (`jobs/copy.page`).
    .index("by_job_object", ["jobId", "objectId"]),

  /** Every distinct config the app has passed; the newest is the current one. */
  config: defineTable({
    hash: v.string(),
    config: vRuntimeConfig,
    updatedAt: v.number(),
  })
    .index("by_hash", ["hash"])
    .index("by_updatedAt", ["updatedAt"]),
});
