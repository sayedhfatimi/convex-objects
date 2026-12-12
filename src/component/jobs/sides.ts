import { v } from "convex/values";
import { adapterFor } from "../../providers/registry.js";
import type { ObjectMeta } from "../../providers/types.js";
import type {
  CredentialPurpose,
  ObjectsError,
  RuntimeConfig,
  StoreConfig,
} from "../../shared/types.js";
import { vStoreConfig } from "../../shared/validators.js";
import type { Doc, Id } from "../_generated/dataModel.js";
import type { ActionCtx, QueryCtx } from "../_generated/server.js";
import type { NamedStore } from "../config.js";
import { secretsOf } from "../credentials.js";
import { adapterContext, isPermanent, refusal } from "../verify.js";
import type { Side } from "./transfer.js";

/** What a job's steps share: the two sides of a transfer, and how a step's failures and results are judged. */

export const vSide = v.object({
  store: v.string(),
  tenant: v.optional(v.string()),
  storeConfig: vStoreConfig,
  credentialsHandle: v.string(),
});

export type SideInfo = typeof vSide.type;

export const vMethod = v.union(
  v.literal("server"),
  v.literal("partCopy"),
  v.literal("stream"),
  v.literal("multipart"),
);

export function sideOf(
  config: RuntimeConfig | null,
  store: string,
  tenant: string | undefined,
): SideInfo | undefined {
  const storeConfig = config?.stores[store];
  if (config === null || storeConfig === undefined) return undefined;
  return {
    store,
    storeConfig,
    credentialsHandle: config.credentialsHandle,
    ...(tenant === undefined ? {} : { tenant }),
  };
}

/** The live item and its job, or `null` once either has settled. */
export async function running(
  ctx: Pick<QueryCtx, "db">,
  id: Id<"jobItems">,
): Promise<{ item: Doc<"jobItems">; job: Doc<"jobs"> } | null> {
  const item = await ctx.db.get(id);
  if (item?.status !== "running") return null;
  const job = await ctx.db.get(item.jobId);
  if (job?.status !== "running") return null;
  return { item, job };
}

/** A store and its call's adapter context, as one side of a transfer. */
export async function side(
  ctx: ActionCtx,
  info: SideInfo | undefined,
  remember: (secrets: string[]) => void,
  purpose: CredentialPurpose = "copy",
): Promise<Side> {
  if (info === undefined) {
    throw new Error("the config the transfer runs under is missing");
  }
  const adapter = adapterFor(info.storeConfig);
  const named: NamedStore = {
    name: info.store,
    config: info.storeConfig,
    adapter,
    caps: adapter.capabilities,
  };
  const actx = await adapterContext(ctx, info, purpose, (c) =>
    remember(secretsOf(c)),
  );
  return { ...named, actx };
}

/** A failure retrying won't fix: anything but a provider or credentials error, or a provider 4xx. */
export function permanent(e: ObjectsError): boolean {
  const { code } = e.data;
  return (code !== "PROVIDER" && code !== "CREDENTIALS") || isPermanent(e.data);
}

/** Why the bytes found at the destination aren't the object's, or `null`. */
export function mismatch(
  store: StoreConfig,
  name: string,
  meta: ObjectMeta | null,
  size: number,
  contentType: string | undefined,
): string | null {
  if (meta === null) return "nothing was found at the destination";
  if (meta.size !== size) return `${meta.size} bytes arrived, ${size} expected`;
  return contentType === undefined
    ? null
    : refusal(store, name, meta, contentType);
}

/**
 * Whether a transfer's source is as it was when the item began (`begin`):
 * still ready, no replacement or content type change open, at the same
 * store and key with the same etag, and of the type it had then
 * (`item.srcType`; an item begun before that was pinned compares with the
 * type the destination was registered with, `destType`). A copy or move of
 * anything else would record bytes, or a type, that are neither version.
 * The type is checked apart from the etag: a self-copy with a new type
 * keeps a single-part object's etag (an MD5 of the same bytes).
 */
export function sourceUnchanged(
  object: Doc<"objects">,
  item: Doc<"jobItems">,
  destType: string | undefined,
): boolean {
  const sameType =
    item.srcType !== undefined
      ? (object.contentType ?? null) === item.srcType
      : destType === undefined || typeOf(object) === destType;
  return (
    object.status === "ready" &&
    object.replacing === undefined &&
    object.retyping === undefined &&
    object.store === item.srcStore &&
    object.key === item.key &&
    object.etag === item.srcEtag &&
    sameType
  );
}

/** The type a transfer registers its destination with (`begin`). */
export const typeOf = (object: Pick<Doc<"objects">, "contentType">) =>
  object.contentType ?? "application/octet-stream";
