/// <reference types="vite/client" />

import type { PaginationResult } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { minio, NOW, setup } from "../../test/harness.js";
import type { ObjectInfo } from "../client/index.js";
import { resetAdapters } from "../providers/registry.js";
import { register } from "../test.js";
import { api } from "./_generated/api.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.ts");

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test('ping returns "ok"', async () => {
  const t = convexTest(schema, modules);
  register(t, "objects");
  expect(await t.query(api.queries.ping, {})).toBe("ok");
  await t.finishAllScheduledFunctions(vi.runAllTimers);
});

describe("listPrefix", () => {
  beforeEach(() => {
    vi.setSystemTime(NOW);
    resetScript();
  });
  afterEach(() => resetAdapters());

  const stores = {
    files: minio,
    media: { ...minio, keyPrefix: "m/" },
    conv: { provider: "convex" as const },
  };

  /** Every page of a listing, `numItems` at a time, and the page sizes. */
  async function pages(
    run: (cursor: string | null) => Promise<PaginationResult<ObjectInfo>>,
  ) {
    const all: ObjectInfo[] = [];
    const sizes: number[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 100; i++) {
      const r = await run(cursor);
      all.push(...r.page);
      sizes.push(r.page.length);
      if (r.isDone) return { all, sizes };
      cursor = r.continueCursor;
    }
    throw new Error("listPrefix never finished");
  }

  test("lists a tenant's objects under a prefix in key order, every status, never a move's leftover", async () => {
    const { t, objects, settle, ready, create, upload, inComponent } =
      setup(stores);
    const b = await ready({ key: "a/b" });
    // A failed upload: the bytes stored are not of the declared type.
    const bad = await create({ key: "a/f" });
    await upload("a/f", "hello", "text/plain");
    await t.run((ctx) => objects.completeUpload(ctx, { id: bad.id }));
    await settle();
    const pending = await create({ key: "a/c" });
    const gone = await ready({ key: "a/a" });
    await t.run((ctx) => objects.delete(ctx, gone.id));
    await settle();
    await ready({ key: "a/d", tenant: "t1" });
    await ready({ key: "ab" });
    const left = await ready({ key: "a/e" });
    // As a move leaves its source row: hidden from every read.
    await inComponent((ctx) => ctx.db.patch(left.id, { movedTo: b.id }));

    const r = await t.run((ctx) =>
      objects.listPrefix(ctx, {
        store: "files",
        prefix: "a/",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(r.isDone).toBe(true);
    expect(r.page.map((o) => [o.key, o.status])).toEqual([
      ["a/a", "deleted"],
      ["a/b", "ready"],
      ["a/c", "pending"],
      ["a/f", "failed"],
    ]);
    expect(r.page[2]?.id).toBe(pending.id);

    const t1 = await t.run((ctx) =>
      objects.listPrefix(ctx, {
        store: "files",
        prefix: "a/",
        tenant: "t1",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(t1.page.map((o) => [o.key, o.tenant])).toEqual([["a/d", "t1"]]);
  });

  test("pages through one tenant's keys among another's", async () => {
    const { t, objects, ready } = setup(stores);
    const mine: string[] = [];
    for (let i = 0; i < 6; i++) {
      const key = `p/${i}`;
      if (i % 2 === 0) {
        await ready({ key });
        mine.push(key);
      } else {
        await ready({ key, tenant: "other" });
      }
    }
    const { all, sizes } = await pages((cursor) =>
      t.run((ctx) =>
        objects.listPrefix(ctx, {
          store: "files",
          prefix: "p/",
          paginationOpts: { numItems: 2, cursor },
        }),
      ),
    );
    expect(all.map((o) => o.key)).toEqual(mine);
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(2);
  });

  test('a key with U+10FFFF right after the prefix is listed, under the prefix and under ""', async () => {
    const { t, objects, ready } = setup(stores);
    for (const key of ["a/b", "a/\u{10FFFF}x", "a0", "\u{10FFFF}/y"]) {
      await ready({ key });
    }
    const list = (prefix: string) =>
      t.run((ctx) =>
        objects.listPrefix(ctx, {
          store: "files",
          prefix,
          paginationOpts: { numItems: 10, cursor: null },
        }),
      );
    expect((await list("a/")).page.map((o) => o.key)).toEqual([
      "a/b",
      "a/\u{10FFFF}x",
    ]);
    expect((await list("")).page.map((o) => o.key)).toEqual([
      "a/b",
      "a/\u{10FFFF}x",
      "a0",
      "\u{10FFFF}/y",
    ]);
  });

  test("a prefix that matches nothing gives one empty, finished page", async () => {
    const { t, objects, ready } = setup(stores);
    await ready({ key: "a/b" });
    const r = await t.run((ctx) =>
      objects.listPrefix(ctx, {
        store: "files",
        prefix: "zz/",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(r).toMatchObject({ page: [], isDone: true });
  });

  test("Convex storage is refused CAPABILITY appKeys", async () => {
    const { t, objects } = setup(stores);
    await expect(
      t.run((ctx) =>
        objects.listPrefix(ctx, {
          store: "conv",
          prefix: "",
          paginationOpts: { numItems: 10, cursor: null },
        }),
      ),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "appKeys" },
    });
  });

  test('"" lists a store with a keyPrefix whole; another prefix must be under it', async () => {
    const { t, objects, ready } = setup(stores);
    await ready({ store: "media", key: "m/x" });
    await ready({ store: "media" });
    const r = await t.run((ctx) =>
      objects.listPrefix(ctx, {
        store: "media",
        prefix: "",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(r.page).toHaveLength(2);
    await expect(
      t.run((ctx) =>
        objects.listPrefix(ctx, {
          store: "media",
          prefix: "x/",
          paginationOpts: { numItems: 10, cursor: null },
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "KEY_INVALID" } });
  });

  test("a prefix with a lone surrogate is KEY_INVALID, under the keyPrefix or not", async () => {
    const { t, objects } = setup(stores);
    for (const [store, prefix] of [
      ["files", "a\uD800"],
      ["files", "\uDC00"],
      ["media", "m/\uD83D"],
    ] as const) {
      await expect(
        t.run((ctx) =>
          objects.listPrefix(ctx, {
            store,
            prefix,
            paginationOpts: { numItems: 10, cursor: null },
          }),
        ),
        JSON.stringify(prefix),
      ).rejects.toMatchObject({
        data: {
          code: "KEY_INVALID",
          message: "invalid prefix: not well-formed Unicode (a lone surrogate)",
        },
      });
    }
  });

  test("a key with a character past U+FFFF right after the prefix is listed", async () => {
    const { t, objects, ready } = setup(stores);
    await ready({ key: "e/😀" });
    await ready({ key: "e/�" });
    await ready({ key: "e0" });
    const r = await t.run((ctx) =>
      objects.listPrefix(ctx, {
        store: "files",
        prefix: "e/",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(r.page.map((o) => o.key)).toEqual(["e/�", "e/😀"]);
  });
});
