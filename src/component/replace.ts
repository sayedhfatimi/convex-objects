import { v } from "convex/values";
import {
  type ObjectId,
  type ObjectRef,
  ObjectsError,
  type RuntimeConfig,
  type UploadTarget,
} from "../shared/types.js";
import { checkExpiresAt } from "../shared/units.js";
import {
  checkSinglePut,
  checkSize,
  checkType,
  needsMultipart,
} from "../shared/uploadRules.js";
import {
  vObjectRef,
  vRuntimeConfig,
  vUploadTarget,
} from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import {
  action,
  internalMutation,
  type MutationCtx,
  mutation,
} from "./_generated/server.js";
import {
  configForRow,
  type NamedStore,
  recordConfig,
  storeOf,
} from "./config.js";
import { sweepConvexWrites } from "./orphans.js";
import { keyHeld, namedByCaller, resolveRef, rowsAtKey } from "./queries.js";
import {
  addStray,
  cleanupNow,
  keyStrays,
  linkExpiry,
  type Stray,
  scheduleStrays,
  syncStrayKeys,
} from "./strays.js";
import {
  partPlan,
  refuseWhileRetyping,
  signer,
  signParts,
} from "./uploadChecks.js";
import {
  adjust,
  heldBytes,
  reserve,
  unreserved,
  versionBytes,
} from "./usage.js";

/**
 * The most superseded single-PUT replacements per object whose links are
 * still live: each may still upload, so each is a reserved stray.
 */
export const MAX_SUPERSEDED = 4;

/**
 * Replacing an object, keeping its id (spec "Replacing an object"): opening
 * a replacement (single PUT, Convex upload or, from an action, multipart),
 * and settling one that failed or never arrived. Its verification is
 * `verify.run`'s, as for any upload.
 */

const describeRef = (ref: ObjectRef | string) =>
  typeof ref === "string"
    ? `id ${ref}`
    : `key "${ref.key}" in store "${ref.store}"`;

/**
 * A key no row has used: `keyPrefix + id + "." + time`, so a component key
 * stays under the prefix and tied to its row; never the row's own keys, its
 * strays, or a key any row is registered at or replacing to.
 */
export async function freshKey(
  ctx: MutationCtx,
  store: NamedStore,
  row: Doc<"objects">,
  now: number,
): Promise<string> {
  const base = `${store.config.keyPrefix}${row._id}.${now.toString(36)}`;
  const own = new Set([
    row.key,
    row.replacing?.key,
    ...(row.strays ?? []).map((s) => s.key),
  ]);
  const used = async (key: string) =>
    own.has(key) ||
    (await rowsAtKey(ctx, store.name, key)).length > 0 ||
    (await keyHeld(ctx, store.name, key));
  let key = base;
  for (let n = 2; await used(key); n++) key = `${base}-${n}`;
  return key;
}

const vReplaceArgs = {
  config: vRuntimeConfig,
  ref: vObjectRef,
  contentType: v.string(),
  size: v.number(),
  expiresAt: v.optional(v.number()),
};

/**
 * `replace`'s transaction, for the mutation and the action alike: checks the
 * replace, re-counts the quota and opens the replacement on the row. A
 * component key gets a fresh key each time, so a superseded replacement's
 * link can never reach the object; the superseded key becomes a stray,
 * deleted once its link has expired (its multipart, if any, aborted at
 * once). `mode` says who sends the bytes: an upload link signed in a
 * mutation (`link`: past the store's threshold it throws, as `create`
 * does), or from an action (`action`: past the threshold it is planned as
 * multipart), or the component itself in one write (`server`: `server.put`,
 * up to the provider's single-PUT limit, with no link issued).
 */
export async function openReplacement(
  ctx: MutationCtx,
  args: {
    config: RuntimeConfig;
    ref: ObjectRef | string;
    contentType: string;
    size: number;
    expiresAt?: number;
  },
  mode: "link" | "action" | "server",
) {
  const { config, ref, contentType, size, expiresAt } = args;
  await recordConfig(ctx, config);
  checkExpiresAt(expiresAt);
  const row = await resolveRef(ctx, ref);
  if (row === null) {
    throw new ObjectsError("NOT_FOUND", `no object at ${describeRef(ref)}`);
  }
  const found = await configForRow(ctx, row);
  if (found === null) {
    throw new Error(
      `object ${row._id}: the config it was created under is missing`,
    );
  }
  const { store } = found;
  if (store.config.immutable) {
    throw new ObjectsError(
      "IMMUTABLE",
      `store "${store.name}" is immutable: its objects can't be replaced`,
    );
  }
  // A replace or put into Convex storage.
  await sweepConvexWrites(ctx, store.config);
  const open = row.replacing;
  if (
    (row.status !== "ready" && row.status !== "replacing") ||
    open?.completedBy !== undefined
  ) {
    throw new ObjectsError(
      "NOT_READY",
      open?.completedBy !== undefined
        ? `object ${row._id} is verifying its replacement`
        : `object ${row._id} is ${row.status}: only a ready object can be replaced`,
    );
  }
  refuseWhileRetyping(row);
  // A verification ran out of retries around the join: the key may hold
  // the new bytes or the previous version, and only the sweep can tell.
  // Superseding now would drop the upload the sweep must look at.
  if (open?.joinUnknown === true) {
    throw new ObjectsError(
      "NOT_READY",
      `object ${row._id}: the previous replacement is still being checked; retry later`,
    );
  }
  checkSize(store, size);
  checkType(store, contentType);
  const multipart = mode === "action" && needsMultipart(store, size);
  if (multipart) partPlan(store, size);
  else if (mode !== "server") checkSinglePut(store, size);
  else if (size > store.caps.maxSinglePut) {
    throw new ObjectsError(
      "TOO_LARGE",
      `${size} bytes is over store "${store.name}"'s single-write limit of ${store.caps.maxSinglePut}`,
    );
  }

  const now = Date.now();
  const convex = store.adapter.uploadUrl !== undefined;
  const inPlace = !convex && row.componentKey !== true;
  // The superseded replacement: its open multipart is aborted now; bytes its
  // single PUT may still write are deleted once that link has expired, and
  // its declared size stays reserved until then.
  const added: Stray[] = [];
  if (open?.uploadId !== undefined && open.key !== undefined) {
    added.push({
      key: open.key,
      uploadId: open.uploadId,
      startedAt: open.startedAt,
    });
  } else if (open?.key !== undefined && !inPlace) {
    const after = linkExpiry(open.linkIssuedAt, store, now);
    // Superseded replacements only (they carry reserved bytes): keys that
    // merely wait for an old link don't count.
    const inFlight = (row.strays ?? []).filter(
      (s) => s.bytes !== undefined && s.after !== undefined && s.after > now,
    ).length;
    if (after !== undefined && inFlight >= MAX_SUPERSEDED) {
      throw new ObjectsError(
        "QUOTA",
        `object ${row._id} has too many replacements in flight; retry after the upload link expires`,
      );
    }
    added.push({
      key: open.key,
      ...(after === undefined ? {} : { after }),
      ...(open.declaredSize === undefined ? {} : { bytes: open.declaredSize }),
    });
  }
  let strays = row.strays ?? [];
  for (const s of added) strays = addStray(strays, s);
  const delta =
    heldBytes({ ...row, strays, replacing: { declaredSize: size } }) -
    heldBytes(row);
  if (delta > 0) {
    await reserve(ctx, store, row.tenant, row.owner, delta, 0, "bytes");
  } else if (delta < 0) {
    await adjust(ctx, store, row.tenant, row.owner, { bytes: delta });
  }
  const key = convex
    ? undefined
    : inPlace
      ? row.key
      : await freshKey(ctx, store, row, now);
  const pendingExpiresAt = now + store.config.pendingTtl * 1000;
  const attempt = `${now.toString(36)}.${Math.random().toString(36).slice(2, 10)}`;
  // In place, a superseded single-PUT link still writes the same key: the
  // row's latest link time covers it.
  const linkIssuedAt =
    inPlace && open?.linkIssuedAt !== undefined
      ? Math.max(row.linkIssuedAt ?? 0, open.linkIssuedAt)
      : undefined;
  await ctx.db.patch(row._id, {
    ...(inPlace ? { status: "replacing" as const } : {}),
    ...(linkIssuedAt === undefined ? {} : { linkIssuedAt }),
    failure: undefined,
    ...(added.length > 0 ? { strays } : {}),
    replacing: {
      declaredSize: size,
      contentType,
      startedAt: now,
      pendingExpiresAt,
      attempt,
      ...(multipart ? { multipart: true } : {}),
      // A single PUT is signed to the key below (none for a server write).
      ...(!multipart && !convex && mode !== "server"
        ? { linkIssuedAt: now }
        : {}),
      ...(key === undefined ? {} : { key }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      // The component's own write: `completeUpload` refuses it.
      ...(mode === "server" ? { server: true as const } : {}),
    },
  });
  await syncStrayKeys(ctx, row._id);
  await ctx.scheduler.runAt(pendingExpiresAt, internal.housekeeping.due, {
    id: row._id,
  });
  await scheduleStrays(ctx, row._id, added, now);
  const headers = {
    contentType,
    ...(row.contentDisposition === undefined
      ? {}
      : { contentDisposition: row.contentDisposition }),
  };
  return { row, found, key, fresh: !inPlace, multipart, headers, attempt };
}

/**
 * Starts replacing a `ready` object, keeping its id (spec "Replacing an
 * object"), and returns where the new version goes: a single PUT (S3, for
 * the store's `uploadTtl`) or an upload URL (Convex). Report it sent with
 * `complete` and the row's id (the sweep settles it otherwise, after the
 * store's `pendingTtl`).
 *
 * A component-chosen key (and every Convex object) gets the new version at
 * a fresh key, signed `If-None-Match: *` where the store honours it; until
 * it is verified the row stays `ready`, serving the old version; on
 * verification the row moves to it and the old key is deleted, so a failed
 * replace leaves the old version intact. An app-chosen key is overwritten in place
 * (never conditional): the row is `replacing`, and links serve whatever the
 * key holds (the new bytes, unverified, once the PUT lands); if
 * verification fails it is `failed`, its previous version overwritten.
 *
 * Refused on an `immutable` store (`IMMUTABLE`), and while a replacement is
 * being verified (`NOT_READY`); one not yet reported is superseded (to a
 * new fresh key for a component key). The quota holds the larger of the old
 * and new sizes until the new one is verified, plus each superseded
 * single-PUT replacement's declared size until its link expires and its key
 * is cleaned; at most `MAX_SUPERSEDED` of those may be live per object
 * (`QUOTA` past that). Past the multipart threshold
 * it starts from an action (`replaceFromAction`); here it throws
 * `CAPABILITY`, as `create` does.
 */
export const replace = mutation({
  args: vReplaceArgs,
  returns: v.object({ id: v.string(), target: vUploadTarget }),
  handler: async (ctx, args) => {
    const { row, found, key, fresh, headers } = await openReplacement(
      ctx,
      args,
      "link",
    );
    const sign = await signer(ctx, found.config, found.store, row.tenant);
    return {
      id: row._id as unknown as ObjectId,
      target: await sign(key, headers, { size: args.size, fresh }),
    };
  },
});

/**
 * `replaceFromAction`'s transaction: a single-PUT or Convex replace is
 * opened and signed here; a multipart one is opened, and its parts are left
 * to the action.
 */
export const openReplace = internalMutation({
  args: vReplaceArgs,
  returns: v.union(
    v.object({ id: v.id("objects"), target: vUploadTarget }),
    v.object({
      id: v.id("objects"),
      key: v.string(),
      config: vRuntimeConfig,
      store: v.string(),
      tenant: v.optional(v.string()),
      contentDisposition: v.optional(v.string()),
      attempt: v.string(),
    }),
  ),
  handler: async (ctx, args) => {
    const { row, found, key, fresh, multipart, headers, attempt } =
      await openReplacement(ctx, args, "action");
    if (!multipart) {
      const sign = await signer(ctx, found.config, found.store, row.tenant);
      return {
        id: row._id,
        target: await sign(key, headers, { size: args.size, fresh }),
      };
    }
    if (key === undefined) {
      throw new Error(`store "${row.store}": a multipart upload needs a key`);
    }
    return {
      id: row._id,
      key,
      config: found.config,
      store: found.store.name,
      attempt,
      ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
      ...(headers.contentDisposition === undefined
        ? {}
        : { contentDisposition: headers.contentDisposition }),
    };
  },
});

/**
 * `replace` from an action: past the store's multipart threshold the new
 * version goes multipart (the provider's upload started and every part
 * signed for `uploadTtl`, as `startMultipart` does); otherwise as `replace`.
 */
export const replaceFromAction = action({
  args: vReplaceArgs,
  returns: v.object({ id: v.string(), target: vUploadTarget }),
  handler: async (ctx, args): Promise<{ id: string; target: UploadTarget }> => {
    const opened = await ctx.runMutation(internal.replace.openReplace, args);
    if ("target" in opened && opened.target !== undefined) {
      return { id: opened.id as unknown as ObjectId, target: opened.target };
    }
    const store = storeOf(opened.config, opened.store);
    const target = await signParts(ctx, {
      config: opened.config,
      store,
      id: opened.id,
      key: opened.key,
      contentType: args.contentType,
      size: args.size,
      attempt: opened.attempt,
      ...(opened.tenant === undefined ? {} : { tenant: opened.tenant }),
      ...(opened.contentDisposition === undefined
        ? {}
        : { contentDisposition: opened.contentDisposition }),
    });
    return { id: opened.id as unknown as ObjectId, target };
  },
});

/**
 * An open replacement failed. In place (an app key, status `replacing`),
 * once a single PUT or a joined multipart may have written the key, the
 * previous version was overwritten: the row fails and releases all it held,
 * and its cleanup, scheduled now, deletes what is at the key. Otherwise (a fresh
 * key, or an in-place multipart not yet joined) the previous version is
 * intact: the row is `ready`, serving it, with the reason in `failure`, and
 * releases what the replacement added (no hook runs). An open multipart is
 * aborted through a stray unless `bytesGone`; a fresh key's bytes are
 * deleted (unless `bytesGone`) and once more when its link expires. A file
 * a caller named on an app store is left in the app's storage, and the
 * failure says so.
 */
export async function failReplacement(
  ctx: MutationCtx,
  row: Doc<"objects">,
  reason: string,
  bytesGone: boolean,
  /**
   * The caller knows an in-place replacement never reached the key (a
   * restore or `put` that failed before its PUT, or whose HEAD still shows
   * the old etag: `stillHolds`): the previous version is intact.
   */
  opts: { intact?: boolean } = {},
): Promise<void> {
  const found = await configForRow(ctx, row);
  const release = (delta: { bytes: number; count?: number }) =>
    found === null
      ? Promise.resolve()
      : adjust(ctx, found.store, row.tenant, row.owner, delta);
  const r = row.replacing;
  const now = Date.now();
  // In place, only a joined multipart or a single PUT can have overwritten
  // the previous version; a multipart not yet joined left it as it was.
  const intact =
    opts.intact === true || (r?.multipart === true && r.joined !== true);
  if (row.status === "replacing" && !intact) {
    const linkIssuedAt =
      Math.max(row.linkIssuedAt ?? 0, r?.linkIssuedAt ?? 0) || undefined;
    await ctx.db.patch(row._id, {
      status: "failed",
      failure: `${reason}; the previous version was overwritten`,
      replacing: undefined,
      linkIssuedAt,
      // Still open (a join unknown at the end): the failure's cleanup aborts it.
      ...(r?.uploadId === undefined ? {} : { uploadId: r.uploadId }),
      ...(row.strays === undefined ? {} : { strays: unreserved(row.strays) }),
    });
    await release({ bytes: -heldBytes(row), count: -1 });
    // The failed bytes at the key are cleaned up now, as any failure's.
    if (found !== null) await cleanupNow(ctx, row._id);
    return;
  }
  // The previous version is intact and keeps serving. An open multipart is
  // aborted (kept as a stray until it is); a fresh key's bytes are deleted,
  // and once more when a link still live for it expires, unless a caller
  // named them (an app store's file, `namedByCaller`): those are left.
  const added: Stray[] = [];
  const left = namedByCaller(found?.store ?? null, row, "replacement");
  if (r?.key !== undefined && !left) {
    if (r.uploadId !== undefined) {
      if (!bytesGone) {
        added.push({
          key: r.key,
          uploadId: r.uploadId,
          startedAt: r.startedAt,
        });
      }
    } else if (row.status !== "replacing") {
      if (found !== null) {
        added.push(
          ...keyStrays(r.key, r.linkIssuedAt, found.store, now, !bytesGone),
        );
      } else if (!bytesGone) {
        added.push({ key: r.key });
      }
    }
  }
  let strays = row.strays;
  for (const s of added) strays = addStray(strays, s);
  await ctx.db.patch(row._id, {
    ...(row.status === "replacing" ? { status: "ready" as const } : {}),
    replacing: undefined,
    failure: `the replace failed: ${reason}${left ? `; the file ${r?.key} was left in the app's storage` : ""}`,
    ...(added.length > 0 ? { strays } : {}),
  });
  await syncStrayKeys(ctx, row._id);
  await release({ bytes: -(versionBytes(row) - (row.size ?? 0)) });
  await scheduleStrays(ctx, row._id, added, now);
}

/**
 * An in-place replacement's key still holds the previous version: nothing
 * new arrived, so the replace is dropped and the row is `ready` as before,
 * releasing what the replacement added. No hook runs.
 */
export const unchanged = internalMutation({
  args: { id: v.id("objects") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row?.status !== "replacing" || row.replacing === undefined) {
      return null;
    }
    const found = await configForRow(ctx, row);
    await ctx.db.patch(id, { status: "ready", replacing: undefined });
    if (found !== null) {
      await adjust(ctx, found.store, row.tenant, row.owner, {
        bytes: -(versionBytes(row) - (row.size ?? 0)),
      });
    }
    return null;
  },
});
