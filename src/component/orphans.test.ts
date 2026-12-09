/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { HOUR, minio, NOW, type Row, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";
import type { RuntimeConfig } from "../shared/types.js";
import { pageOf } from "./orphans.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetAdapters();
});

/** A Convex store whose files can be claimed for at most 1 h 15 min. */
const media = {
  provider: "convex" as const,
  pendingTtl: "1h",
  uploadTtl: "15m",
};
/** Its `pendingTtl` plus `uploadTtl` plus the sweep's 1 h margin. */
const HORIZON = HOUR + 15 * 60_000 + HOUR;

type Db = {
  db: {
    insert(table: string, doc: Record<string, unknown>): Promise<string>;
    patch(id: string, fields: Record<string, unknown>): Promise<void>;
    delete(id: string): Promise<void>;
  };
};

function harness(stores: Parameters<typeof setup>[0]) {
  const h = setup(stores);
  const files = async () =>
    (
      await h.inComponent<Row[]>((ctx) =>
        ctx.db.system.query("_storage").collect(),
      )
    ).map((f) => f._id);
  /** When each file was stored, by id. */
  const storedAt = async () =>
    new Map(
      (
        await h.inComponent<Row[]>((ctx) =>
          ctx.db.system.query("_storage").collect(),
        )
      ).map((f) => [f._id, f._creationTime as number]),
    );
  const store = (n = 1) =>
    h.inComponent<string[]>(async (ctx) => {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        ids.push(await ctx.storage.store(new Blob([`file ${i}`])));
      }
      return ids;
    });
  const sweep = () =>
    (
      h.t as unknown as {
        fun(
          p: { componentPath: string; udfPath: string },
          a: unknown,
        ): Promise<unknown>;
      }
    ).fun({ componentPath: "objects", udfPath: "orphans:sweep" }, {});
  /** The sweep's one row: its cursor and, while a run is scheduled, `at`. */
  const guard = async () => {
    const all = await h.rows("storageSweep");
    expect(all).toHaveLength(1);
    return all[0] as Row & { checkedThrough: number; at?: number };
  };
  /** When sweep runs are scheduled and not yet run. */
  const scheduled = async () =>
    (
      await h.inComponent<Row[]>((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      )
    )
      .filter(
        (f) =>
          f.name === "orphans:sweep" &&
          (f.state as { kind: string }).kind === "pending",
      )
      .map((f) => f.scheduledTime as number);
  const createMedia = () =>
    h.t.run((ctx) =>
      h.objects.createUpload(ctx, {
        store: "media",
        owner: "o",
        contentType: "image/png",
        size: 4,
      }),
    );
  return {
    ...h,
    files,
    storedAt,
    store,
    sweep,
    guard,
    scheduled,
    createMedia,
  };
}

/** A row holding `key` in store "media", written directly. */
const holder = (fields: Record<string, unknown>) => ({
  store: "media",
  owner: "o",
  origin: "upload",
  configHash: "h",
  createdAt: NOW,
  ...fields,
});

describe("the Convex storage orphan sweep", () => {
  test("a file uploaded but never completed is deleted once the horizon has passed, and not before", async () => {
    const { until, files, storedAt, store, guard, scheduled, createMedia } =
      harness({ media });
    await createMedia();
    // A second upload finds the sweep already scheduled.
    await createMedia();
    expect(await guard()).toMatchObject({ checkedThrough: 0, at: NOW });
    expect(await scheduled()).toEqual([NOW]);
    const [file] = await store();
    const due = Math.ceil(
      ((await storedAt()).get(file as string) ?? 0) + HORIZON,
    );
    // The first run finds nothing old enough and waits for the file.
    await until(due - 60_000);
    expect(await files()).toEqual([file]);
    expect((await guard()).at).toBe(due);
    await until(due);
    expect(await files()).toEqual([]);
    // Nothing is left to check: the sweep stops.
    expect((await guard()).at).toBeUndefined();
    expect(await scheduled()).toEqual([]);
  });

  test("stops when idle, so every scheduled function can run out; the next upload restarts it", async () => {
    const {
      t,
      objects,
      files,
      store,
      guard,
      scheduled,
      createMedia,
      row,
      inComponent,
    } = harness({ media });
    const { id } = await createMedia();
    // The bytes the upload declared: 4 bytes of image/png.
    const kept = await inComponent<string>((ctx) =>
      ctx.storage.store(new Blob(["abcd"], { type: "image/png" })),
    );
    await t.run((ctx) => objects.completeUpload(ctx, { id, storageId: kept }));
    await createMedia();
    const [orphan] = await store();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await row(id)).toMatchObject({ status: "ready", key: kept });
    expect(await files()).toEqual([kept]);
    expect(orphan).toBeDefined();
    const stopped = await guard();
    expect(stopped.at).toBeUndefined();
    expect(stopped.checkedThrough).toBeGreaterThan(NOW);

    await createMedia();
    const restarted = await guard();
    expect(restarted.checkedThrough).toBe(stopped.checkedThrough);
    // Now (convex-test's mutation clock may read a millisecond apart).
    expect(restarted.at).toBeCloseTo(Date.now(), -1);
    expect(await scheduled()).toEqual([restarted.at]);
  });

  test("a server-side write into Convex storage starts it too", async () => {
    const { t, objects, guard, scheduled } = harness({ media });
    const config = await t.run(() =>
      (objects as unknown as { config(): Promise<RuntimeConfig> }).config(),
    );
    // `put`'s transaction, as copies and creates from a URL insert theirs.
    await (
      t as unknown as {
        fun(
          p: { componentPath: string; udfPath: string },
          a: unknown,
        ): Promise<unknown>;
      }
    ).fun(
      { componentPath: "objects", udfPath: "server:openPut" },
      { config, store: "media", owner: "o", contentType: "image/png", size: 4 },
    );
    expect(await guard()).toMatchObject({ checkedThrough: 0, at: NOW });
    expect(await scheduled()).toEqual([NOW]);
  });

  test("an upload reschedules a sweep whose run is more than an hour overdue", async () => {
    const { guard, scheduled, createMedia, inComponent } = harness({ media });
    await createMedia();
    const { _id } = await guard();
    // As if the scheduled run had been lost: its time is long past.
    vi.setSystemTime(NOW + HOUR + 1000);
    await inComponent((ctx) => ctx.db.patch(_id, { at: NOW }));
    await createMedia();
    expect((await guard()).at).toBe(NOW + HOUR + 1000);
    expect(await scheduled()).toEqual([NOW, NOW + HOUR + 1000]);
    // Overdue by less than an hour, it is left alone.
    await inComponent((ctx) => ctx.db.patch(_id, { at: NOW + 1001 }));
    await createMedia();
    expect((await guard()).at).toBe(NOW + 1001);
    expect(await scheduled()).toHaveLength(2);
  });

  test("checks a file exactly once it is older than the horizon", async () => {
    const { create, files, storedAt, store, sweep, guard } = harness({
      files: minio,
      media,
    });
    // An S3 upload records a config naming the Convex store, so no sweep
    // runs on its own here.
    await create();
    const [file] = await store();
    const at = (await storedAt()).get(file as string) as number;
    vi.setSystemTime(Math.floor(at) + HORIZON - 1);
    await sweep();
    expect(await files()).toEqual([file]);
    expect((await guard()).at).toBe(Math.ceil(at + HORIZON));
    vi.setSystemTime(Math.ceil(at) + HORIZON);
    await sweep();
    expect(await files()).toEqual([]);
  });

  test("never deletes a file a row, a replacement, a stray or a pending upload holds", async () => {
    const {
      create,
      files,
      storedAt,
      store,
      sweep,
      guard,
      inComponent,
      createMedia,
    } = harness({ files: minio, media });
    await create();
    // The last two files nothing holds.
    const [
      ready,
      current,
      replacement,
      stray,
      reported,
      deleting,
      failed,
      tombstone,
      cleaned,
    ] = await store(10);
    const ids = await inComponent<Record<string, string>>(async (ctx) => {
      const { db } = ctx as unknown as Db;
      const a = await db.insert(
        "objects",
        holder({ status: "ready", key: ready }),
      );
      const b = await db.insert(
        "objects",
        holder({
          status: "ready",
          key: current,
          replacing: {
            key: replacement,
            startedAt: NOW,
            pendingExpiresAt: NOW + HOUR,
          },
        }),
      );
      await db.insert("strayKeys", { store: "media", key: stray, object: b });
      // Reported, its verification under way.
      await db.insert("objects", holder({ status: "pending", key: reported }));
      // Its provider delete not yet run.
      await db.insert("objects", holder({ status: "deleting", key: deleting }));
      // Failed, its bytes owed a delete until its cleanup sets `purgeAt`.
      await db.insert("objects", holder({ status: "failed", key: failed }));
      // A tombstone and a cleaned-up failure hold nothing.
      await db.insert("objects", holder({ status: "deleted", key: tombstone }));
      await db.insert(
        "objects",
        holder({ status: "failed", key: cleaned, purgeAt: NOW + HOUR }),
      );
      return { a, b };
    });
    vi.setSystemTime(NOW + HORIZON + 1000);
    // A pending upload whose file is younger than the horizon.
    await createMedia();
    const [recent] = await store();
    await sweep();
    expect((await files()).sort()).toEqual(
      [
        ready,
        current,
        replacement,
        stray,
        reported,
        deleting,
        failed,
        recent,
      ].sort(),
    );
    const cursor = await guard();
    expect(cursor.checkedThrough).toBeLessThan(NOW + 1000);
    // The next run waits for the recent file to age past the horizon.
    expect(cursor.at).toBe(
      Math.ceil(((await storedAt()).get(recent as string) ?? 0) + HORIZON),
    );

    // The cursor advanced: a second run re-checks nothing, so a file
    // released after its check stays (its row was dropped by hand here).
    await inComponent((ctx) =>
      (ctx as unknown as Db).db.delete(ids.a as string),
    );
    await sweep();
    expect((await guard()).checkedThrough).toBe(cursor.checkedThrough);
    expect(await files()).toContain(ready);
  });

  test("checks 100 files per mutation, running again at once while pages are full", async () => {
    const { create, files, store, sweep, settle, guard } = harness({
      files: minio,
      media,
    });
    await create();
    await store(250);
    vi.setSystemTime(NOW + HORIZON + 1000);
    await sweep();
    expect(await files()).toHaveLength(150);
    expect((await guard()).at).toBe(NOW + HORIZON + 1000);
    await settle();
    expect(await files()).toEqual([]);
    expect((await guard()).at).toBeUndefined();
  });

  test("deletes nothing while no recorded config names a Convex store", async () => {
    const { create, files, store, sweep, guard } = harness({ files: minio });
    await create();
    await store(3);
    vi.setSystemTime(NOW + 7 * 24 * HOUR);
    await sweep();
    expect(await files()).toHaveLength(3);
    expect(await guard()).toMatchObject({
      checkedThrough: 0,
      at: NOW + 7 * 24 * HOUR + HOUR,
    });
  });
});

describe("a sweep page", () => {
  const files = (...times: number[]) =>
    times.map((t, i) => ({ _id: `f${i}`, _creationTime: t }));

  test("takes everything read when no more than the cap", () => {
    expect(pageOf(files(1, 2, 3), 3)).toEqual({
      files: files(1, 2, 3),
      full: false,
    });
  });

  test("takes the cap when files were read past it", () => {
    expect(pageOf(files(1, 2, 3, 4), 3)).toEqual({
      files: files(1, 2, 3),
      full: true,
    });
  });

  test("stops before files stored at one instant that run past the cap", () => {
    const read = files(1, 2, 3, 3);
    expect(pageOf(read, 3)).toEqual({ files: read.slice(0, 2), full: true });
  });

  test("takes a page that is all one instant, so the sweep moves on", () => {
    const read = files(5, 5, 5, 5);
    expect(pageOf(read, 3)).toEqual({ files: read.slice(0, 3), full: true });
  });
});
