import { v } from "convex/values";
import { filesOf } from "../providers/presets.js";
import type { StoreConfig } from "../shared/types.js";
import { internal } from "./_generated/api.js";
import { internalMutation, type MutationCtx } from "./_generated/server.js";
import { convexStores } from "./config.js";
import { keyHeld } from "./queries.js";

/**
 * The orphan sweep over this component's Convex file storage. A Convex
 * upload stores its file before anyone reports it: a client that POSTs to
 * an upload URL and never completes leaves a file no row names, and Convex
 * storage can't be listed by key. So every file in the component's
 * `_storage` is checked once, in creation order, after it has aged past any
 * possible claim (the horizon), and deleted unless a row holds it.
 *
 * The sweep runs only while files wait to be checked: it stops once none
 * is left past its cursor, and every path that writes Convex storage
 * restarts it (`sweepConvexWrites`).
 */

/** Files one sweep mutation checks. */
const SWEEP_PAGE = 100;
/**
 * How long a run waits when no Convex store is recorded, and how overdue a
 * scheduled run may be before a restart takes the chain for lost.
 */
const SWEEP_INTERVAL_MS = 3_600_000;
/** Added to the longest claim window, so a file is checked well past it. */
const HORIZON_MARGIN_MS = 3_600_000;

/**
 * Starts the sweep unless a run is scheduled: called on every write to
 * Convex storage. A run more than an hour overdue counts as lost (its chain
 * died), and is scheduled again. The cursor is kept across stops, so a
 * restart never re-checks a file.
 */
export async function startStorageSweep(ctx: MutationCtx): Promise<void> {
  const now = Date.now();
  const guard = await ctx.db.query("storageSweep").first();
  if (guard?.at !== undefined && guard.at >= now - SWEEP_INTERVAL_MS) return;
  if (guard === null) {
    await ctx.db.insert("storageSweep", { checkedThrough: 0, at: now });
  } else {
    await ctx.db.patch(guard._id, { at: now });
  }
  await ctx.scheduler.runAt(now, internal.orphans.sweep, {});
}

/**
 * `startStorageSweep` if `store` is on the component's own Convex storage:
 * bytes may be written to it. Never for an app store: the app's storage is
 * the app's, and the sweep reads only the component's.
 */
export async function sweepConvexWrites(
  ctx: MutationCtx,
  store: StoreConfig,
): Promise<void> {
  if (filesOf(store) === "component") await startStorageSweep(ctx);
}

/**
 * The files one run checks, from up to `cap + 1` read in creation order;
 * `full` when more were read than it checks. The cursor moves to the last
 * file checked, and the next run reads after it, so a page must never end
 * inside a group of files stored at one instant: the group's rest would be
 * skipped. A page whose last instant runs on past the cap stops before
 * that instant instead, and the next run starts with the whole group.
 * Only a page that is a single instant from end to end is taken as it is,
 * so the sweep moves on: it needs more than `cap` files with one
 * `_creationTime`. Convex rarely gives two files one: of 50 stored at once
 * from one action on a self-hosted backend, two shared one in one run of
 * the backend probe (`example/convex/backendProbes.ts`) and none in others.
 */
export function pageOf<T extends { _creationTime: number }>(
  read: T[],
  cap: number,
): { files: T[]; full: boolean } {
  const past = read[cap];
  if (past === undefined) return { files: read, full: false };
  const page = read.slice(0, cap);
  const before = page.filter((f) => f._creationTime < past._creationTime);
  return { files: before.length > 0 ? before : page, full: true };
}

/**
 * Checks the next files stored after the cursor and at least the horizon
 * ago (the longest `pendingTtl` plus the longest `uploadTtl` of any Convex
 * store in any recorded config, plus an hour), at most 100 per run in
 * creation order. A file is held if any Convex store's row, open
 * replacement or stray holds its storage id (`keyHeld`); one that nothing
 * holds is deleted. The cursor moves past every file checked, so none is
 * checked twice.
 *
 * The next run follows at once while a page was full; else when the oldest
 * file left ages past the horizon. With no file left past the cursor, the
 * sweep stops (`at` cleared) until the next write restarts it. With no
 * Convex store recorded, nothing can be told held, so nothing is deleted.
 *
 * A pending upload's file can only be claimed while its row lives (at most
 * `pendingTtl` after the link was issued), and a copy into Convex storage
 * records its storage id on its row right after the upload: past the
 * horizon, a file no row holds is never claimed.
 */
export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const guard = await ctx.db.query("storageSweep").first();
    const after = guard?.checkedThrough ?? 0;
    const settle = async (checkedThrough: number, at: number | undefined) => {
      if (guard === null) {
        await ctx.db.insert("storageSweep", {
          checkedThrough,
          ...(at === undefined ? {} : { at }),
        });
      } else {
        await ctx.db.patch(guard._id, { checkedThrough, at });
      }
      if (at !== undefined) {
        await ctx.scheduler.runAt(at, internal.orphans.sweep, {});
      }
    };
    const stores = await convexStores(ctx);
    if (stores.size === 0) {
      await settle(after, now + SWEEP_INTERVAL_MS);
      return null;
    }
    let pendingTtl = 0;
    let uploadTtl = 0;
    for (const configs of stores.values()) {
      for (const store of configs) {
        pendingTtl = Math.max(pendingTtl, store.pendingTtl);
        uploadTtl = Math.max(uploadTtl, store.uploadTtl);
      }
    }
    const horizon = (pendingTtl + uploadTtl) * 1000 + HORIZON_MARGIN_MS;
    const read = await ctx.db.system
      .query("_storage")
      .withIndex("by_creation_time", (q) =>
        q.gt("_creationTime", after).lte("_creationTime", now - horizon),
      )
      .take(SWEEP_PAGE + 1);
    const { files, full } = pageOf(read, SWEEP_PAGE);
    for (const file of files) {
      let held = false;
      for (const name of stores.keys()) {
        if (await keyHeld(ctx, name, file._id)) {
          held = true;
          break;
        }
      }
      // No log entry: Convex storage can't be listed, so nothing adopts
      // from it (`cleaned.ts`).
      if (!held) await ctx.storage.delete(file._id);
    }
    const checkedThrough = files.at(-1)?._creationTime ?? after;
    if (full) {
      await settle(checkedThrough, now);
      return null;
    }
    // Every file old enough is checked: the next is younger than the horizon.
    const next = await ctx.db.system
      .query("_storage")
      .withIndex("by_creation_time", (q) =>
        q.gt("_creationTime", checkedThrough),
      )
      .first();
    await settle(
      checkedThrough,
      next === null ? undefined : Math.ceil(next._creationTime + horizon),
    );
    return null;
  },
});
