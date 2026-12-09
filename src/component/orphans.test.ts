/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { HOUR, minio, NOW, type Row, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";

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
    delete(id: string): Promise<void>;
  };
  storage: { store(blob: Blob): Promise<string> };
};

/** When the sweep runs next: its guard row's `at`. */
async function nextRun(rows: (table: string) => Promise<Row[]>) {
  const guards = await rows("storageSweep");
  expect(guards).toHaveLength(1);
  return guards[0]?.at as number;
}

function harness(stores: Parameters<typeof setup>[0]) {
  const h = setup(stores);
  const files = async () =>
    (
      await h.inComponent<Row[]>((ctx) =>
        ctx.db.system.query("_storage").collect(),
      )
    ).map((f) => f._id);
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
  const createMedia = () =>
    h.t.run((ctx) =>
      h.objects.createUpload(ctx, {
        store: "media",
        owner: "o",
        contentType: "image/png",
        size: 4,
      }),
    );
  return { ...h, files, store, sweep, createMedia };
}

describe("the Convex storage orphan sweep", () => {
  test("a file uploaded but never completed is deleted once the horizon has passed, and not before", async () => {
    const { rows, until, files, store, createMedia } = harness({ media });
    await createMedia();
    // A second upload finds the sweep already scheduled.
    await createMedia();
    expect(await rows("storageSweep")).toMatchObject([
      { checkedThrough: 0, at: NOW },
    ]);
    const [file] = await store();
    // The sweep runs hourly; at 2 h the file is younger than the horizon.
    await until(NOW + 2 * HOUR);
    expect(await rows("objects")).toEqual([]);
    expect(await files()).toEqual([file]);
    await until(NOW + 3 * HOUR);
    expect(await files()).toEqual([]);
    // The next run an hour on (scheduled runs start a millisecond late here).
    expect(await nextRun(rows)).toBeCloseTo(NOW + 4 * HOUR, -1);
  });

  test("checks a file exactly once it is older than the horizon", async () => {
    const { create, files, store, sweep, inComponent } = harness({
      files: minio,
      media,
    });
    // An S3 upload records a config naming the Convex store, so no sweep
    // runs on its own here.
    await create();
    const [file] = await store();
    const [meta] = await inComponent<Row[]>((ctx) =>
      ctx.db.system.query("_storage").collect(),
    );
    const at = meta?._creationTime as number;
    vi.setSystemTime(Math.floor(at) + HORIZON - 1);
    await sweep();
    expect(await files()).toEqual([file]);
    vi.setSystemTime(Math.ceil(at) + HORIZON);
    await sweep();
    expect(await files()).toEqual([]);
  });

  test("never deletes a file a row, a replacement, a stray or a pending upload holds", async () => {
    const { rows, create, files, store, sweep, inComponent, createMedia } =
      harness({ files: minio, media });
    await create();
    // The last file nothing holds.
    const [ready, current, replacement, stray, reported, tombstone] =
      await store(7);
    const ids = await inComponent<Record<string, string>>(async (ctx) => {
      const { db } = ctx as unknown as Db;
      const base = {
        store: "media",
        owner: "o",
        origin: "upload",
        configHash: "h",
        createdAt: NOW,
      };
      const a = await db.insert("objects", {
        ...base,
        status: "ready",
        key: ready,
      });
      const b = await db.insert("objects", {
        ...base,
        status: "ready",
        key: current,
        replacing: {
          key: replacement,
          startedAt: NOW,
          pendingExpiresAt: NOW + HOUR,
        },
      });
      await db.insert("strayKeys", { store: "media", key: stray, object: b });
      // Reported, its verification under way.
      await db.insert("objects", { ...base, status: "pending", key: reported });
      // A tombstone holds nothing: its bytes are owed no delete.
      await db.insert("objects", {
        ...base,
        status: "deleted",
        key: tombstone,
      });
      return { a, b };
    });
    vi.setSystemTime(NOW + HORIZON + 1000);
    // A pending upload whose file is younger than the horizon.
    await createMedia();
    const [recent] = await store();
    await sweep();
    expect((await files()).sort()).toEqual(
      [ready, current, replacement, stray, reported, recent].sort(),
    );
    const [cursor] = await rows("storageSweep");
    expect(cursor?.checkedThrough).toBeLessThan(NOW + 1000);

    // The cursor advanced: a second run re-checks nothing, so a file
    // released after its check stays (its row was dropped by hand here).
    await inComponent((ctx) =>
      (ctx as unknown as Db).db.delete(ids.a as string),
    );
    await sweep();
    expect((await rows("storageSweep"))[0]?.checkedThrough).toBe(
      cursor?.checkedThrough,
    );
    expect(await files()).toContain(ready);
  });

  test("checks 100 files per mutation, running again at once while pages are full", async () => {
    const { rows, create, files, store, sweep, settle } = harness({
      files: minio,
      media,
    });
    await create();
    await store(250);
    vi.setSystemTime(NOW + HORIZON + 1000);
    await sweep();
    expect(await files()).toHaveLength(150);
    expect(await rows("storageSweep")).toMatchObject([
      { at: NOW + HORIZON + 1000 },
    ]);
    await settle();
    expect(await files()).toEqual([]);
    expect(await nextRun(rows)).toBeCloseTo(NOW + HORIZON + 1000 + HOUR, -1);
  });
});
