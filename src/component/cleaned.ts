import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import {
  internalMutation,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server.js";

/**
 * The cleaned-keys log: keys whose bytes the component deleted lately, so
 * an adoption never registers bytes its (older) listing still showed. An
 * entry is written in the mutation that drops the key's hold (the row's
 * status, its stray, the row itself), and swept an hour later.
 */

/** How long an entry is kept: far longer than one adoption step takes. */
export const CLEANED_TTL_MS = 3_600_000;
/** Entries one sweep mutation deletes. */
const SWEEP_BATCH = 500;
/** Clock skew allowed between the action that lists and the mutation that registers. */
export const LISTING_SKEW_MS = 60_000;

/**
 * Logs that `key`'s bytes in `store` were deleted now: the key's one entry
 * gets this `cleanedAt`. Schedules the sweep if none is pending. Not for
 * stores on the component's own Convex storage: it can't be listed, so
 * nothing adopts from it (the app's can, so app stores log).
 */
export async function logCleaned(
  ctx: MutationCtx,
  store: string,
  key: string,
): Promise<void> {
  const now = Date.now();
  const entry = await ctx.db
    .query("cleanedKeys")
    .withIndex("by_store_key", (q) => q.eq("store", store).eq("key", key))
    .unique();
  if (entry === null) {
    await ctx.db.insert("cleanedKeys", { store, key, cleanedAt: now });
  } else {
    await ctx.db.patch(entry._id, { cleanedAt: now });
  }
  if ((await ctx.db.query("cleanedKeysSweep").first()) === null) {
    const at = now + CLEANED_TTL_MS;
    await ctx.db.insert("cleanedKeysSweep", { at });
    await ctx.scheduler.runAt(at, internal.cleaned.sweep, {});
  }
}

/**
 * Whether `key`'s bytes were deleted in any of `stores` since a listing
 * taken at `listedAt` (less the allowed clock skew): that listing may show
 * bytes that are gone. `stores` is the key space `key` lives in: one store,
 * or for an app key every app store (they share the app's storage ids).
 */
export async function cleanedSince(
  ctx: Pick<QueryCtx, "db">,
  stores: readonly string[],
  key: string,
  listedAt: number,
): Promise<boolean> {
  for (const store of stores) {
    const entry = await ctx.db
      .query("cleanedKeys")
      .withIndex("by_store_key", (q) => q.eq("store", store).eq("key", key))
      .unique();
    if (entry !== null && entry.cleanedAt >= listedAt - LISTING_SKEW_MS) {
      return true;
    }
  }
  return false;
}

/**
 * Deletes entries an hour old or more, 500 per run over `by_cleanedAt`:
 * another run follows at once while a full batch was deleted, else one is
 * scheduled for when the oldest entry left ages out (none: the sweep
 * stops until the next entry is logged).
 */
export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const old = await ctx.db
      .query("cleanedKeys")
      // Inclusive, so a run at an entry's `cleanedAt + TTL` (as scheduled
      // below) always deletes it: no run without progress.
      .withIndex("by_cleanedAt", (q) =>
        q.lte("cleanedAt", now - CLEANED_TTL_MS),
      )
      .take(SWEEP_BATCH);
    for (const entry of old) await ctx.db.delete(entry._id);
    const guard = await ctx.db.query("cleanedKeysSweep").first();
    let at: number | null = now;
    if (old.length < SWEEP_BATCH) {
      const oldest = await ctx.db
        .query("cleanedKeys")
        .withIndex("by_cleanedAt")
        .first();
      at = oldest === null ? null : oldest.cleanedAt + CLEANED_TTL_MS;
    }
    if (at === null) {
      if (guard !== null) await ctx.db.delete(guard._id);
      return null;
    }
    if (guard === null) await ctx.db.insert("cleanedKeysSweep", { at });
    else await ctx.db.patch(guard._id, { at });
    await ctx.scheduler.runAt(at, internal.cleaned.sweep, {});
    return null;
  },
});
