import { v } from "convex/values";
import { internal } from "./_generated/api.js";
import { internalMutation } from "./_generated/server.js";
import { configForRow } from "./config.js";
import {
  cleanupPool,
  enqueueClean,
  holdForRetype,
  RETRY_LATER_MS,
  startDelete,
} from "./deletes.js";
import { retireKey } from "./retired.js";
import { linkExpiry, strayDue, syncStrayKeys } from "./strays.js";
import { discardUpload, enqueueVerify } from "./verify.js";

/**
 * A row's scheduled check. Each row schedules its own (no cron, no scan of
 * the register): at `pendingExpiresAt` when created, at a replacement's
 * `pendingExpiresAt`, at `expiresAt` once ready, at once when it fails
 * (`cleanupNow`), at `purgeAt` once a tombstone or a cleaned-up failure, at
 * a stray's `after`, and an hour after provider work that ran out of
 * retries. A check that fires early, or for a state the row has
 * left, does nothing; one for a row that is gone does nothing. A row whose
 * config is gone is skipped: nothing about it can be done.
 *
 * - `pending` past `pendingExpiresAt`: the sweep. An upload already reported
 *   is being verified, so it is looked at again in an hour; one whose
 *   single-PUT link is still live waits until it expires; otherwise it is
 *   marked `completedBy: "sweep"` and verified as a sweep (`verify.run`),
 *   which accepts valid bytes or discards the upload. A Convex upload
 *   nobody reported has no storage id to look at, and is discarded.
 * - An open replacement past its `pendingExpiresAt`: swept the same way.
 * - `ready` or `replacing` past `expiresAt`: deleted, as `delete` does.
 * - `deleting`, `failed` or anything with strays due (no upload link can
 *   write them any more): its owed provider work runs (`deletes.clean`),
 *   retried hourly until it succeeds; a failed row is then kept for
 *   `tombstoneRetention`.
 * - `deleted` or `failed` past `purgeAt`, with no strays left: purged from
 *   the register; on an `immutable` store its key is retired (`retiredKeys`).
 */
export const due = internalMutation({
  args: { id: v.id("objects") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row === null) return null;
    const found = await configForRow(ctx, row);
    if (found === null) return null;
    const now = Date.now();
    // A sweep never runs while the upload's own link may still write: what
    // it discards could be written again after it. It waits for the link.
    const waitForLink = async (issuedAt: number | undefined) => {
      const live = linkExpiry(issuedAt, found.store, now);
      if (live === undefined) return false;
      await ctx.scheduler.runAt(live, internal.housekeeping.due, { id });
      return true;
    };
    const later = () =>
      ctx.scheduler.runAfter(RETRY_LATER_MS, internal.housekeeping.due, {
        id,
      });

    const straysDue = (row.strays ?? []).some((s) => strayDue(s, now));
    // Purged once no stray awaits a provider delete.
    if (
      row.purgeAt !== undefined &&
      row.purgeAt <= now &&
      row.strays === undefined
    ) {
      await ctx.db.delete(id);
      await syncStrayKeys(ctx, id);
      await retireKey(ctx, found.store, row);
      return null;
    }
    switch (row.status) {
      case "pending": {
        if (row.pendingExpiresAt === undefined || row.pendingExpiresAt > now) {
          return null;
        }
        // Being verified: never swept underneath its verification.
        if (row.completedBy !== undefined) {
          await later();
          return null;
        }
        if (await waitForLink(row.linkIssuedAt)) return null;
        if (row.key === undefined) {
          await discardUpload(ctx, row);
          return null;
        }
        await ctx.db.patch(id, { completedBy: "sweep" });
        await enqueueVerify(ctx, [{ id, sweep: true }]);
        await later();
        return null;
      }
      case "ready":
      case "replacing": {
        if (row.expiresAt !== undefined && row.expiresAt <= now) {
          await startDelete(ctx, row);
          return null;
        }
        const r = row.replacing;
        if (r !== undefined && r.pendingExpiresAt <= now) {
          if (r.completedBy !== undefined) {
            await later();
            return null;
          }
          if (await waitForLink(r.linkIssuedAt)) return null;
          if (r.key === undefined) {
            await discardUpload(ctx, row);
            return null;
          }
          await ctx.db.patch(id, { replacing: { ...r, completedBy: "sweep" } });
          await enqueueVerify(ctx, [{ id, sweep: true }]);
          await later();
          return null;
        }
        if (straysDue) await enqueueClean(ctx, id, cleanupPool);
        return null;
      }
      // Everything housekeeping cleans runs in the background, so it goes on
      // the cleanup pool (`cleanupPool`): strays, retries of deletes that ran
      // out of retries, a failure's cleanup. Only verification (the sweep,
      // above) and the expiry the store asked for (`startDelete`) go on
      // `verify`.
      case "deleting":
        // After provider work ran out of retries (it records why), or a
        // delete that waited for a type change whose completion never
        // queued it (`startDelete`): once that change is no longer running.
        if (row.failure !== undefined) {
          await enqueueClean(ctx, id, cleanupPool);
        } else if (row.retyping !== undefined) {
          if (await holdForRetype(ctx, row)) await later();
          else await enqueueClean(ctx, id, cleanupPool);
        }
        return null;
      case "failed":
        // A failure's first cleanup (scheduled as it fails, `cleanupNow`), a
        // retry of one that ran out of retries, or its late-link strays.
        if (row.purgeAt === undefined || straysDue) {
          await enqueueClean(ctx, id, cleanupPool);
        }
        return null;
      case "deleted":
        if (straysDue) await enqueueClean(ctx, id, cleanupPool);
        return null;
    }
  },
});
