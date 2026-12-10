import {
  type Limits,
  ObjectsError,
  type QuotaUsage,
  type ScopeUsage,
} from "../shared/types.js";
import type { Doc } from "./_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";
import type { NamedStore } from "./config.js";

type Scope = Doc<"usage">["scope"];

/** The counter rows a store's quota keeps for an owner: per owner, per tenant, or both. */
function scopesOf(
  store: NamedStore,
  owner: string,
): { scope: Scope; owner?: string; limits: Limits }[] {
  const quota = store.config.quota;
  const scopes: { scope: Scope; owner?: string; limits: Limits }[] = [];
  if (quota?.perOwner) {
    scopes.push({ scope: "owner", owner, limits: quota.perOwner });
  }
  if (quota?.perTenant)
    scopes.push({ scope: "tenant", limits: quota.perTenant });
  return scopes;
}

async function counter(
  ctx: Pick<QueryCtx, "db">,
  store: string,
  scope: Scope,
  tenant: string | undefined,
  owner: string | undefined,
) {
  return await ctx.db
    .query("usage")
    .withIndex("by_scope", (q) =>
      q
        .eq("store", store)
        .eq("scope", scope)
        .eq("tenant", tenant)
        .eq("owner", owner),
    )
    .unique();
}

/**
 * An owner's totals in each scope the store's quota declares, pending
 * uploads included, with that scope's limits; `null` for a store with no
 * quota (or an empty one). A scope with no counter yet reads zero.
 */
export async function usageOf(
  ctx: Pick<QueryCtx, "db">,
  store: NamedStore,
  tenant: string | undefined,
  owner: string,
): Promise<QuotaUsage | null> {
  const scopes = scopesOf(store, owner);
  if (scopes.length === 0) return null;
  const usage: QuotaUsage = {};
  for (const s of scopes) {
    const row = await counter(ctx, store.name, s.scope, tenant, s.owner);
    const totals: ScopeUsage = {
      bytes: row?.bytes ?? 0,
      count: row?.count ?? 0,
      limits: s.limits,
    };
    usage[s.scope] = totals;
  }
  return usage;
}

async function write(
  ctx: MutationCtx,
  store: string,
  scope: Scope,
  tenant: string | undefined,
  owner: string | undefined,
  next: { bytes: number; count: number },
  existing: Doc<"usage"> | null,
) {
  if (existing) {
    await ctx.db.patch(existing._id, next);
  } else {
    await ctx.db.insert("usage", { store, scope, tenant, owner, ...next });
  }
}

/**
 * Counts `count` new objects of `bytes` in total against the store's quota,
 * pending uploads included, or throws `QUOTA` (and writes nothing). With
 * `check: "bytes"` only the byte limits are checked (a verified upload's
 * real size, its count already settled). A store without a quota is never
 * touched, so busy writers don't contend on a counter.
 */
export async function reserve(
  ctx: MutationCtx,
  store: NamedStore,
  tenant: string | undefined,
  owner: string,
  bytes: number,
  count = 1,
  check: "all" | "bytes" = "all",
): Promise<void> {
  const scopes = scopesOf(store, owner);
  const updates = [];
  for (const s of scopes) {
    const row = await counter(ctx, store.name, s.scope, tenant, s.owner);
    const next = {
      bytes: (row?.bytes ?? 0) + bytes,
      count: (row?.count ?? 0) + count,
    };
    const who = s.scope === "owner" ? "owner" : "tenant";
    if (
      check === "all" &&
      s.limits.count !== undefined &&
      next.count > s.limits.count
    ) {
      throw new ObjectsError(
        "QUOTA",
        `the ${who}'s quota of ${s.limits.count} objects in store "${store.name}" is used up`,
      );
    }
    if (s.limits.bytes !== undefined && next.bytes > s.limits.bytes) {
      throw new ObjectsError(
        "QUOTA",
        `the ${who}'s quota of ${s.limits.bytes} bytes in store "${store.name}" would be exceeded`,
      );
    }
    updates.push({ s, row, next });
  }
  for (const { s, row, next } of updates) {
    await write(ctx, store.name, s.scope, tenant, s.owner, next, row);
  }
}

/**
 * Moves the store's quota totals by `delta` (negative to release), never below
 * zero and without a limit check: the real size of a verified upload, a
 * failed or deleted object. A store without a quota is never touched.
 */
export async function adjust(
  ctx: MutationCtx,
  store: NamedStore,
  tenant: string | undefined,
  owner: string,
  delta: { bytes?: number; count?: number },
): Promise<void> {
  for (const s of scopesOf(store, owner)) {
    const row = await counter(ctx, store.name, s.scope, tenant, s.owner);
    const next = {
      bytes: Math.max(0, (row?.bytes ?? 0) + (delta.bytes ?? 0)),
      count: Math.max(0, (row?.count ?? 0) + (delta.count ?? 0)),
    };
    await write(ctx, store.name, s.scope, tenant, s.owner, next, row);
  }
}

type Held = {
  size?: number;
  declaredSize?: number;
  replacing?: { declaredSize?: number };
  strays?: { bytes?: number }[];
};

/**
 * The bytes a row's version holds against its store's quota: its real size
 * once verified, else the declared one; while a replacement is open, the
 * larger of the old and the new (both may be stored at once).
 */
export function versionBytes(row: Held): number {
  const base = row.size ?? row.declaredSize ?? 0;
  const next = row.replacing?.declaredSize;
  return next === undefined ? base : Math.max(base, next);
}

/**
 * All the bytes a row holds against its store's quota: its version's, plus
 * those still reserved for superseded replacements whose links may upload
 * until their strays are cleaned.
 */
export function heldBytes(row: Held): number {
  let held = versionBytes(row);
  for (const s of row.strays ?? []) held += s.bytes ?? 0;
  return held;
}

/** Strays with their reservations dropped: the row's whole holding was released at once. */
export function unreserved<T extends { bytes?: number }>(strays: T[]): T[] {
  return strays.map(({ bytes: _, ...s }) => s as T);
}
