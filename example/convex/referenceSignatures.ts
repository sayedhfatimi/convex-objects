import type {
  FunctionReference,
  PaginationOptions,
  PaginationResult,
} from "convex/server";
import type {
  AdoptInput,
  CheckInput,
  CheckReport,
  CompleteUploadInput,
  CopyInput,
  CreateFromUrlInput,
  CreateUploadInput,
  CredentialsArgs,
  DeletedEvent,
  DeletePrefixInput,
  DownloadOptions,
  JobItem,
  JobItemStatus,
  JobStatus,
  ListArgs,
  ListPrefixInput,
  ListProviderInput,
  MoveInput,
  ObjectId,
  ObjectInfo,
  ObjectRef,
  Objects,
  ObjectsOptions,
  ProviderMeta,
  PutInput,
  QuotaUsage,
  RegisterInput,
  ReplaceInput,
  S3Credentials,
  UpdateMetadataInput,
  UploadedEvent,
  UploadLinksInput,
  UploadTarget,
  UploadTargetInput,
  UrlTarget,
} from "../../src/client/index.js";
import type { ComponentApi } from "../../src/component/_generated/component.js";
import type { ActionCtx, MutationCtx, QueryCtx } from "./_generated/server";
import type { Equals, Expect, OBJECTS_MEMBERS } from "./referenceNames";

/**
 * The documented signatures. Each member is copied verbatim into
 * `docs/reference/`, and the assertions at the bottom make `tsc` fail when a
 * member drifts from the real `Objects` class. This file holds only types, no
 * Convex functions.
 */

// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface ObjectsMethods {
  createUpload(ctx: MutationCtx | ActionCtx, input: CreateUploadInput): Promise<{ id: ObjectId; target: UploadTarget }>;
  completeUpload(ctx: MutationCtx | ActionCtx, input: CompleteUploadInput): Promise<void>;
  uploadLinks(ctx: MutationCtx | ActionCtx, input: UploadLinksInput): Promise<{ ids: ObjectId[]; targets: UploadTarget[] }>;
  uploadTarget(ctx: MutationCtx | ActionCtx, input: UploadTargetInput): Promise<UploadTarget>;
  replace(ctx: MutationCtx | ActionCtx, ref: ObjectRef, input: ReplaceInput): Promise<{ id: ObjectId; target: UploadTarget }>;
  updateMetadata(ctx: MutationCtx | ActionCtx, ref: ObjectRef, input: UpdateMetadataInput): Promise<void>;
  register(ctx: MutationCtx | ActionCtx, input: RegisterInput): Promise<ObjectId>;
  forget(ctx: MutationCtx | ActionCtx, ref: ObjectRef): Promise<void>;
  delete(ctx: MutationCtx | ActionCtx, ref: ObjectRef): Promise<void>;
  deleteMany(ctx: MutationCtx | ActionCtx, refs: ObjectRef[]): Promise<void>;
  get(ctx: QueryCtx | MutationCtx | ActionCtx, ref: ObjectRef): Promise<ObjectInfo | null>;
  getByKey(ctx: QueryCtx | MutationCtx | ActionCtx, store: string, key: string, tenant?: string): Promise<ObjectInfo | null>;
  downloadUrl(ctx: QueryCtx | MutationCtx | ActionCtx, ref: ObjectRef, opts?: DownloadOptions): Promise<string | null>;
  downloadUrls(ctx: QueryCtx | MutationCtx | ActionCtx, refs: ObjectRef[], opts?: DownloadOptions): Promise<(string | null)[]>;
  publicUrl(ctx: QueryCtx | MutationCtx | ActionCtx, ref: ObjectRef): Promise<string | null>;
  put(ctx: ActionCtx, input: PutInput): Promise<ObjectId>;
  read(ctx: ActionCtx, ref: ObjectRef, opts?: { range?: [number, number] }): Promise<{ url: string; headers: Record<string, string> } | null>;
  head(ctx: ActionCtx, ref: ObjectRef): Promise<ProviderMeta | null>;
  listProvider(ctx: ActionCtx, input: ListProviderInput): Promise<{ items: { key: string; size: number; etag: string; lastModified: number; contentType?: string }[]; cursor?: string }>;
  check(ctx: ActionCtx, input: CheckInput): Promise<CheckReport>;
  copy(ctx: MutationCtx | ActionCtx, input: CopyInput): Promise<string>;
  move(ctx: MutationCtx | ActionCtx, input: MoveInput): Promise<string>;
  copyToUrl(ctx: ActionCtx, ref: ObjectRef, target: UrlTarget & { headers?: Record<string, string> }): Promise<string>;
  restoreFromUrl(ctx: ActionCtx, ref: ObjectRef, source: UrlTarget): Promise<string>;
  createFromUrl(ctx: ActionCtx, input: CreateFromUrlInput): Promise<{ jobId: string; id: ObjectId }>;
  adopt(ctx: MutationCtx | ActionCtx, input: AdoptInput): Promise<string>;
  reconcile(ctx: MutationCtx | ActionCtx, input: Omit<AdoptInput, "owner">): Promise<string>;
  deletePrefix(ctx: MutationCtx | ActionCtx, input: DeletePrefixInput): Promise<string>;
  job(ctx: QueryCtx | MutationCtx | ActionCtx, jobId: string): Promise<JobStatus | null>;
  jobItems(ctx: QueryCtx | MutationCtx | ActionCtx, jobId: string, args: { status?: JobItemStatus; paginationOpts: PaginationOptions }): Promise<PaginationResult<JobItem>>;
  list(ctx: QueryCtx | MutationCtx | ActionCtx, args: ListArgs): Promise<PaginationResult<ObjectInfo>>;
  listPrefix(ctx: QueryCtx | MutationCtx | ActionCtx, input: ListPrefixInput): Promise<PaginationResult<ObjectInfo>>;
  usage(ctx: QueryCtx | MutationCtx | ActionCtx, args: { store: string; owner: string; tenant?: string }): Promise<QuotaUsage | null>;
}

// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface ObjectsConstructor {
  new (component: ComponentApi, options: ObjectsOptions): Objects;
}

/** The type of the `credentials` option; formatted, because it is copied as it stands. */
type CredentialsOption = FunctionReference<
  "query",
  "internal",
  CredentialsArgs,
  S3Credentials | null
>;

// biome-ignore format: documented signatures are copied verbatim into docs/reference
interface HookOptions {
  credentials: CredentialsOption;
  onUploaded?: FunctionReference<"mutation", "internal", UploadedEvent, null>;
  onDeleted?: FunctionReference<"mutation", "internal", DeletedEvent, null>;
}

type Rest<F> = F extends (ctx: never, ...rest: infer R) => unknown ? R : never;
type Ret<F> = F extends (...args: never[]) => infer R ? R : never;
type HasCtx<F> = Parameters<
  F extends (...a: never[]) => unknown ? F : never
>[0];

/** Parameters after `ctx` and the return type match `Actual[K]`; each documented ctx kind is accepted. */
type Matches<Doc, Actual> = {
  [K in keyof Doc & keyof Actual]: Equals<
    Rest<Doc[K]>,
    Rest<Actual[K]>
  > extends true
    ? Equals<Ret<Doc[K]>, Ret<Actual[K]>> extends true
      ? HasCtx<Doc[K]> extends HasCtx<Actual[K]>
        ? true
        : false
      : false
    : false;
};
type AllTrue<T> = T[keyof T] extends true ? true : false;

export type _objectsKeys = Expect<
  Equals<
    keyof ObjectsMethods,
    Exclude<(typeof OBJECTS_MEMBERS)[number], "component" | "options">
  >
>;
export type _objects = Expect<AllTrue<Matches<ObjectsMethods, Objects>>>;
export type _constructor = Expect<
  Equals<
    ConstructorParameters<ObjectsConstructor>,
    ConstructorParameters<typeof Objects>
  >
>;
export type _hookOptions = Expect<
  Equals<
    HookOptions,
    Pick<ObjectsOptions, "credentials" | "onUploaded" | "onDeleted">
  >
>;
