/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import appSchema from "../../test/app/schema.js";
import { appStorage } from "../../test/harness.js";
import { appStorageFunctions } from "./appStorage.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");

const setup = () => convexTest(appSchema, appModules);
const store = (t: ReturnType<typeof setup>, text: string, type?: string) =>
  t.run((c) =>
    c.storage.store(new Blob([text], type === undefined ? {} : { type })),
  );

describe("the app functions, mounted in a module of the app", () => {
  test("uploadUrl returns a fresh upload URL", async () => {
    const t = setup();
    const a = await t.mutation(appStorage.uploadUrl, {});
    const b = await t.mutation(appStorage.uploadUrl, {});
    expect(a).toMatch(/^https?:\/\//);
    expect(b).not.toBe(a);
  });

  test("fileUrls answers null for ids that are no storage id or have no file", async () => {
    const t = setup();
    const id = await store(t, "x");
    const gone = await store(t, "y");
    await t.run((c) => c.storage.delete(gone as never));
    const urls = await t.query(appStorage.fileUrls, {
      ids: [id, "not-an-id", gone],
    });
    expect(urls[0]).toMatch(/^https?:\/\//);
    expect(urls[1]).toBeNull();
    expect(urls[2]).toBeNull();
  });

  test("fileUrls and fileMeta take at most 500 ids", async () => {
    const t = setup();
    const ok = Array.from({ length: 500 }, () => "x");
    await expect(
      t.query(appStorage.fileUrls, { ids: ok }),
    ).resolves.toHaveLength(500);
    await expect(
      t.query(appStorage.fileUrls, { ids: [...ok, "x"] }),
    ).rejects.toThrow(/at most 500/);
    await expect(
      t.query(appStorage.fileMeta, { ids: [...ok, "x"] }),
    ).rejects.toThrow(/at most 500/);
  });

  test("fileMeta reports size, sha256, type and creation time; null for a missing file", async () => {
    const t = setup();
    const id = await store(t, "hello", "text/plain");
    const bare = await store(t, "hi");
    const [one, two, none, bad] = await t.query(appStorage.fileMeta, {
      ids: [id, bare, "not-an-id", "x".repeat(40)],
    });
    expect(one).toMatchObject({ size: 5, contentType: "text/plain" });
    expect(one?.sha256).toMatch(/\S/);
    expect(one?.creationTime).toBeGreaterThan(0);
    expect(two).toMatchObject({ size: 2 });
    expect(two).not.toHaveProperty("contentType");
    expect(none).toBeNull();
    expect(bad).toBeNull();
  });

  test("filePage lists in creation order over pages and ends with a null cursor", async () => {
    const t = setup();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await store(t, `file ${i}`));
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: {
        files: { id: string; size: number }[];
        cursor: string | null;
      } = await t.query(appStorage.filePage, { cursor, numItems: 2 });
      pages++;
      expect(page.files.length).toBeLessThanOrEqual(2);
      seen.push(...page.files.map((f) => f.id));
      cursor = page.cursor;
    } while (cursor !== null && pages < 10);
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(cursor).toBeNull();
    expect(seen).toEqual(ids);
  });

  test("filePage takes numItems from 1 to 1000", async () => {
    const t = setup();
    for (const numItems of [0, 1001, 1.5]) {
      await expect(
        t.query(appStorage.filePage, { cursor: null, numItems }),
      ).rejects.toThrow(/numItems/);
    }
    await expect(
      t.query(appStorage.filePage, { cursor: null, numItems: 1000 }),
    ).resolves.toMatchObject({ files: [], cursor: null });
  });

  test("deleteFiles removes the files and skips ids that are missing", async () => {
    const t = setup();
    const a = await store(t, "a");
    const b = await store(t, "b");
    await t.mutation(appStorage.deleteFiles, {
      ids: [a, "not-an-id", a, b],
    });
    expect(await t.run((c) => c.storage.getUrl(a as never))).toBeNull();
    expect(await t.run((c) => c.storage.getUrl(b as never))).toBeNull();
  });

  test("deleteFiles takes at most 100 ids", async () => {
    const t = setup();
    const ids = Array.from({ length: 101 }, () => "x");
    await expect(t.mutation(appStorage.deleteFiles, { ids })).rejects.toThrow(
      /at most 100/,
    );
  });
});

describe("a real backend's null content type", () => {
  // A real backend gives a file stored without a type `contentType: null`
  // (convex-test leaves it out), which the functions' own `returns`
  // validators would refuse; both answer "no type" by leaving the field out.
  const row = {
    _id: "file-1",
    _creationTime: 7,
    size: 3,
    sha256: "abc",
    contentType: null,
  };
  const ctx = {
    db: {
      system: {
        normalizeId: (_t: string, id: string) => id,
        get: async () => row,
        query: () => ({
          order: () => ({
            paginate: async () => ({
              page: [row],
              isDone: true,
              continueCursor: "",
            }),
          }),
        }),
      },
    },
  };
  const handler = (fn: unknown) =>
    (
      fn as {
        _handler: (c: unknown, a: unknown) => Promise<unknown>;
      }
    )._handler;

  test("fileMeta leaves the type out", async () => {
    const out = (await handler(appStorageFunctions().fileMeta)(ctx, {
      ids: ["file-1"],
    })) as Record<string, unknown>[];
    expect(out[0]).toEqual({ size: 3, sha256: "abc", creationTime: 7 });
  });

  test("filePage leaves the type out", async () => {
    const out = (await handler(appStorageFunctions().filePage)(ctx, {
      cursor: null,
      numItems: 10,
    })) as { files: Record<string, unknown>[] };
    expect(out.files[0]).toEqual({
      id: "file-1",
      size: 3,
      sha256: "abc",
      creationTime: 7,
    });
  });
});
