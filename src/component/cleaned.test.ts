/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { HOUR, minio, NOW, setup } from "../../test/harness.js";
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

type Db = {
  db: {
    insert(table: string, doc: Record<string, unknown>): Promise<string>;
  };
};

describe("cleaned keys", () => {
  test("a delete logs its key, and the sweep purges the entry an hour later", async () => {
    const { t, objects, rows, settle, advance, ready } = setup({
      files: minio,
    });
    const { id, key } = await ready({ key: "u/a.bin" });
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    const [first] = await rows("cleanedKeys");
    expect(first).toMatchObject({ store: "files", key });
    // A second clean of the key (its late-link stray, once the link
    // expires) updates the one entry: its `cleanedAt` moves on.
    await advance(16 * 60_000);
    const again = await rows("cleanedKeys");
    expect(again).toHaveLength(1);
    expect(again[0]?._id).toBe(first?._id);
    // The link expires 15 min after it was issued, at NOW.
    expect(again[0]?.cleanedAt as number).toBeGreaterThan(
      first?.cleanedAt as number,
    );
    expect(again[0]?.cleanedAt).toBeGreaterThanOrEqual(NOW + 15 * 60_000);
    expect(await rows("cleanedKeysSweep")).toHaveLength(1);
    await advance(2 * HOUR);
    expect(await rows("cleanedKeys")).toEqual([]);
    expect(await rows("cleanedKeysSweep")).toEqual([]);
  });

  test("the sweep purges old entries 500 per mutation, keeping recent ones", async () => {
    const { t, rows, settle, advance, inComponent } = setup({ files: minio });
    await inComponent(async (ctx) => {
      const { db } = ctx as unknown as Db;
      for (let i = 0; i < 1200; i++) {
        await db.insert("cleanedKeys", {
          store: "files",
          key: `old/${i}`,
          cleanedAt: NOW - 2 * HOUR + i,
        });
      }
      for (const key of ["new/a", "new/b"]) {
        await db.insert("cleanedKeys", { store: "files", key, cleanedAt: NOW });
      }
    });
    const sweep = () =>
      (
        t as unknown as {
          fun(
            p: { componentPath: string; udfPath: string },
            a: unknown,
          ): Promise<unknown>;
        }
      ).fun({ componentPath: "objects", udfPath: "cleaned:sweep" }, {});
    await sweep();
    expect(await rows("cleanedKeys")).toHaveLength(702);
    await settle();
    const left = await rows("cleanedKeys");
    expect(left.map((e) => e.key).sort()).toEqual(["new/a", "new/b"]);
    // The next sweep waits for the oldest entry left to age out.
    expect(await rows("cleanedKeysSweep")).toMatchObject([{ at: NOW + HOUR }]);
    await advance(HOUR + 1000);
    expect(await rows("cleanedKeys")).toEqual([]);
    expect(await rows("cleanedKeysSweep")).toEqual([]);
  });
  test("a verify run that finds the bytes already gone still logs the key", async () => {
    // A retried run: the run before deleted the bytes, then crashed before
    // its settling mutation.
    const { t, rows, advance, create } = setup({ files: minio });
    const { id, key } = await create({ key: "u/s.bin" });
    await advance(16 * 60_000);
    await (
      t as unknown as {
        fun(
          p: { componentPath: string; udfPath: string },
          a: unknown,
        ): Promise<unknown>;
      }
    ).fun(
      { componentPath: "objects", udfPath: "verify:run" },
      { id, sweep: true },
    );
    expect(await rows("objects")).toEqual([]);
    expect(await rows("cleanedKeys")).toMatchObject([{ store: "files", key }]);
  });
});
