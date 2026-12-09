import { v } from "convex/values";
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
 */

/** Files one sweep mutation checks. */
const SWEEP_PAGE = 100;
/** How long the sweep waits once every file old enough is checked. */
const SWEEP_INTERVAL_MS = 3_600_000;
/** Added to the longest claim window, so a file is checked well past it. */
const HORIZON_MARGIN_MS = 3_600_000;

/**
 * Starts the sweep unless it is already scheduled: called wherever a Convex
 * upload link is issued. Once started it reschedules itself for good.
 */
export async function startStorageSweep(ctx: MutationCtx): Promise<void> {
  if ((await ctx.db.query("storageSweep").first()) !== null) return;
  const at = Date.now();
  await ctx.db.insert("storageSweep", { checkedThrough: 0, at });
  await ctx.scheduler.runAt(at, internal.orphans.sweep, {});
}

/**
 * Checks the next files stored after the cursor and at least the horizon
 * ago (the longest `pendingTtl` plus the longest `uploadTtl` of any Convex
 * store in any recorded config, plus an hour), 100 per run in creation
 * order. A file is held if any Convex store's row, open replacement or
 * stray holds its storage id (`keyHeld`); one that nothing holds is deleted.
 * The cursor moves past every file checked, so none is checked twice. The
 * next run follows at once while a page was full, else in an hour.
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
    const stores = await convexStores(ctx);
    let pendingTtl = 0;
    let uploadTtl = 0;
    for (const configs of stores.values()) {
      for (const store of configs) {
        pendingTtl = Math.max(pendingTtl, store.pendingTtl);
        uploadTtl = Math.max(uploadTtl, store.uploadTtl);
      }
    }
    const through = now - (pendingTtl + uploadTtl) * 1000 - HORIZON_MARGIN_MS;
    const guard = await ctx.db.query("storageSweep").first();
    const after = guard?.checkedThrough ?? 0;
    const files = await ctx.db.system
      .query("_storage")
      .withIndex("by_creation_time", (q) =>
        q.gt("_creationTime", after).lte("_creationTime", through),
      )
      .take(SWEEP_PAGE);
    const full = files.length === SWEEP_PAGE;
    const checkedThrough = files.at(-1)?._creationTime ?? after;
    if (full) {
      // Files stored at the very instant of the page's last one are checked
      // now too: the cursor moves past them.
      const seen = new Set(files.map((f) => f._id));
      const ties = await ctx.db.system
        .query("_storage")
        .withIndex("by_creation_time", (q) =>
          q.eq("_creationTime", checkedThrough),
        )
        .take(SWEEP_PAGE);
      files.push(...ties.filter((f) => !seen.has(f._id)));
    }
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
    const at = full ? now : now + SWEEP_INTERVAL_MS;
    if (guard === null) {
      await ctx.db.insert("storageSweep", { checkedThrough, at });
    } else {
      await ctx.db.patch(guard._id, { checkedThrough, at });
    }
    await ctx.scheduler.runAt(at, internal.orphans.sweep, {});
    return null;
  },
});
