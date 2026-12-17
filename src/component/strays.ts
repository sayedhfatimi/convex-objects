import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import type { NamedStore } from "./config.js";

/**
 * Strays: keys a row no longer points at whose bytes still await a provider
 * delete, and the upload links that may still write them.
 */
export type Stray = NonNullable<Doc<"objects">["strays"]>[number];

/** Whether a stray's provider work may run now: no upload link can write it any more. */
export const strayDue = (s: Stray, now: number) =>
  s.after === undefined || s.after <= now;

/**
 * `strays` with `s` added. A stray for a key already listed the same way
 * (both due now, or both waiting for a link; neither an abandoned
 * multipart) merges into it: the later `after` wins and reserved bytes add
 * up. A key can so be cleaned now and once more when its link expires.
 */
export function addStray(strays: Stray[] | undefined, s: Stray): Stray[] {
  const list = [...(strays ?? [])];
  const i =
    s.uploadId === undefined
      ? list.findIndex(
          (x) =>
            x.key === s.key &&
            x.uploadId === undefined &&
            (x.after === undefined) === (s.after === undefined),
        )
      : -1;
  const same = i === -1 ? undefined : list[i];
  if (same === undefined) return [...list, s];
  const after =
    same.after === undefined
      ? s.after
      : s.after === undefined
        ? same.after
        : Math.max(same.after, s.after);
  const bytes = (same.bytes ?? 0) + (s.bytes ?? 0);
  list[i] = {
    key: s.key,
    ...(after === undefined ? {} : { after }),
    ...(bytes === 0 ? {} : { bytes }),
  };
  return list;
}

/**
 * When an upload link issued at `issuedAt` expires (the store's
 * `uploadTtl` later), if that is still after `now`; `undefined` once it
 * can't write any more, or if no link was issued.
 */
export function linkExpiry(
  issuedAt: number | undefined,
  store: NamedStore,
  now: number,
): number | undefined {
  if (issuedAt === undefined) return undefined;
  const at = issuedAt + store.config.uploadTtl * 1000;
  return at > now ? at : undefined;
}

/**
 * The strays that clean `key` now (unless `now` is false) and once more when
 * the single-PUT link issued at `issuedAt` expires, if it is still live.
 */
export function keyStrays(
  key: string,
  issuedAt: number | undefined,
  store: NamedStore,
  at: number,
  now = true,
): Stray[] {
  const after = linkExpiry(issuedAt, store, at);
  return [
    ...(now ? [{ key }] : []),
    ...(after === undefined ? [] : [{ key, after }]),
  ];
}

/** Schedules `housekeeping.due` for each stray in `added`: now, or when its link expires. */
export async function scheduleStrays(
  ctx: Pick<MutationCtx, "scheduler">,
  id: Id<"objects">,
  added: Stray[],
  now: number,
): Promise<void> {
  for (const at of new Set(added.map((s) => s.after ?? now))) {
    await ctx.scheduler.runAt(at, internal.housekeeping.due, { id });
  }
}

/**
 * Schedules a failed row's cleanup now (`housekeeping.due`, which queues
 * `deletes.clean`): what is at its key is deleted and an open multipart
 * aborted, and a key its upload link may still write is kept as a stray
 * until that link expires. A failed row holds its key until this cleanup
 * has run (`keyHeld`), so waiting for the row's next scheduled check (its
 * `pendingExpiresAt`, a day by default) would keep the key from a new
 * upload that long.
 */
export async function cleanupNow(
  ctx: Pick<MutationCtx, "scheduler">,
  id: Id<"objects">,
): Promise<void> {
  await ctx.scheduler.runAfter(0, internal.housekeeping.due, { id });
}

/**
 * Brings `strayKeys` in step with row `id`'s `strays` (none once the row is
 * gone): one entry per key it still owes a delete. Called after every write
 * of a row's `strays`.
 */
export async function syncStrayKeys(
  ctx: Pick<MutationCtx, "db">,
  id: Id<"objects">,
): Promise<void> {
  const row = await ctx.db.get(id);
  const owed = new Set((row?.strays ?? []).map((s) => s.key));
  const held = await ctx.db
    .query("strayKeys")
    .withIndex("by_object", (q) => q.eq("object", id))
    .collect();
  for (const entry of held) {
    // A row's store changes only on a move, which hands its strays to the
    // row left at the old store first: an entry still owed stays as it is.
    if (!owed.delete(entry.key)) await ctx.db.delete(entry._id);
  }
  if (row === null) return;
  for (const key of owed) {
    await ctx.db.insert("strayKeys", { store: row.store, key, object: id });
  }
}
