import type {
  GenericActionCtx,
  GenericDataModel,
  GenericMutationCtx,
  GenericQueryCtx,
} from "convex/server";
import type {
  Objects,
  ObjectsOptions,
  StoreInput,
} from "../../src/client/index.js";

/**
 * The public names the API reference must document. `reference.test.ts` checks
 * each has a heading in `docs/reference/`; the assertions at the bottom make
 * `tsc` fail when one of these lists drifts from the class or the options type.
 * This file holds only constants and types, no Convex functions.
 */

/** Every key of `Objects`, including the public `component` and `options`. */
export const OBJECTS_MEMBERS = [
  "component",
  "options",
  "createUpload",
  "completeUpload",
  "uploadLinks",
  "uploadTarget",
  "replace",
  "updateMetadata",
  "register",
  "forget",
  "delete",
  "deleteMany",
  "get",
  "getByKey",
  "downloadUrl",
  "downloadUrls",
  "publicUrl",
  "put",
  "read",
  "head",
  "listProvider",
  "check",
  "copy",
  "move",
  "copyToUrl",
  "restoreFromUrl",
  "createFromUrl",
  "adopt",
  "reconcile",
  "deletePrefix",
  "job",
  "jobItems",
  "list",
  "listPrefix",
  "usage",
] as const;

/** Every key of `ObjectsOptions`. */
export const OPTIONS = [
  "credentials",
  "stores",
  "onUploaded",
  "onDeleted",
  "appStorage",
] as const;

/** Every key of `StoreInput`, documented as `stores.<field>`. */
export const STORE_FIELDS = [
  "provider",
  "bucket",
  "region",
  "endpoint",
  "accountId",
  "jurisdiction",
  "addressing",
  "keyPrefix",
  "maxSize",
  "accept",
  "linkTtl",
  "uploadTtl",
  "pendingTtl",
  "expireAfter",
  "publicBaseUrl",
  "cacheControl",
  "immutable",
  "quota",
  "tombstoneRetention",
  "multipartThreshold",
  "partSize",
  "streamCopyMax",
  "capabilities",
] as const;

/**
 * Which `ctx` each method of `Objects` accepts, worded as the overview's table
 * in `docs/reference/README.md` words it. `reference.test.ts` checks the table
 * matches this; the assertions at the bottom make `tsc` fail when a label no
 * longer matches the method's real first parameter, or a method is missing.
 */
export const CONTEXTS = {
  createUpload: "mutation or action",
  completeUpload: "mutation or action",
  uploadLinks: "mutation or action",
  uploadTarget: "mutation or action",
  replace: "mutation or action",
  updateMetadata: "mutation or action",
  register: "mutation or action",
  forget: "mutation or action",
  delete: "mutation or action",
  deleteMany: "mutation or action",
  get: "query, mutation or action",
  getByKey: "query, mutation or action",
  downloadUrl: "query, mutation or action",
  downloadUrls: "query, mutation or action",
  publicUrl: "query, mutation or action",
  put: "action only",
  read: "action only",
  head: "action only",
  listProvider: "action only",
  check: "action only",
  copy: "mutation or action",
  move: "mutation or action",
  copyToUrl: "action only",
  restoreFromUrl: "action only",
  createFromUrl: "action only",
  adopt: "mutation or action",
  reconcile: "mutation or action",
  deletePrefix: "mutation or action",
  job: "query, mutation or action",
  jobItems: "query, mutation or action",
  list: "query, mutation or action",
  listPrefix: "query, mutation or action",
  usage: "query, mutation or action",
} as const;

export type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
export type Expect<T extends true> = T;

export type _members = Expect<
  Equals<keyof Objects, (typeof OBJECTS_MEMBERS)[number]>
>;
export type _options = Expect<
  Equals<keyof ObjectsOptions, (typeof OPTIONS)[number]>
>;
export type _storeFields = Expect<
  Equals<keyof StoreInput, (typeof STORE_FIELDS)[number]>
>;

/** Every callable member of `Objects`. */
type CallableMember = Exclude<keyof Objects, "component" | "options">;

/** Whether `F`'s first parameter accepts a real Convex context `C`. */
type Accepts<F, C> = F extends (ctx: infer P, ...rest: never[]) => unknown
  ? [C] extends [P]
    ? true
    : false
  : false;

type Q = GenericQueryCtx<GenericDataModel>;
type M = GenericMutationCtx<GenericDataModel>;
type A = GenericActionCtx<GenericDataModel>;

/** The table's wording for what `F` accepts; `never` for any other mix. */
type ContextLabel<F> = [Accepts<F, Q>, Accepts<F, M>, Accepts<F, A>] extends [
  true,
  true,
  true,
]
  ? "query, mutation or action"
  : [Accepts<F, Q>, Accepts<F, M>, Accepts<F, A>] extends [false, true, true]
    ? "mutation or action"
    : [Accepts<F, Q>, Accepts<F, M>, Accepts<F, A>] extends [false, false, true]
      ? "action only"
      : never;

export type _contextKeys = Expect<
  Equals<keyof typeof CONTEXTS, CallableMember>
>;
export type _contexts = Expect<
  Equals<
    typeof CONTEXTS,
    { readonly [K in keyof typeof CONTEXTS]: ContextLabel<Objects[K]> }
  >
>;
