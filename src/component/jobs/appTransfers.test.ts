/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../../test/app/script.js";
import {
  type AppCtx,
  app,
  appFileIds,
  inApp,
  readyIn,
  serveConvexStorage,
  storeInComponent,
} from "../../../test/appFiles.js";
import { minio, NOW, type Row, setup } from "../../../test/harness.js";
import { resetAdapters } from "../../providers/registry.js";
import type { ObjectId } from "../../shared/types.js";

/**
 * Transfers into and out of app stores: copies and moves between an app
 * store and every other kind of store, URL transfers and `put`. These go
 * through the adapter, keyed by the destination's key, so an app store is
 * one more destination; a move between two app stores copies the bytes to
 * a new storage id.
 */

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetAdapters();
});

type Harness = ReturnType<typeof setup>;

const quota = { perOwner: { bytes: 100 } } as const;

/**
 * Two app stores (`files`, `other`), an S3 store (`bucket`) and a Convex
 * store (`media`), each counting its quota; Convex storage, the app's and
 * the component's, served over `fetch`.
 */
function stores() {
  const h = setup({
    files: { ...app, quota },
    other: { ...app, quota },
    bucket: { ...minio, quota },
    media: { provider: "convex", quota },
  });
  serveConvexStorage(h);
  return h;
}

type Kind = "app" | "s3" | "convex";
const storeOf: Record<Kind, string> = {
  app: "files",
  s3: "bucket",
  convex: "media",
};

/** A `ready` object of `kind`, its bytes `body`. */
async function readyOf(h: Harness, kind: Kind, body: string) {
  if (kind === "s3") {
    const { id, key } = await h.ready(
      { store: "bucket", contentType: "text/plain" },
      body,
    );
    return { id, key };
  }
  const { id, storageId } = await readyIn(
    h,
    storeOf[kind],
    body,
    kind === "convex" ? { put: storeInComponent } : {},
  );
  return { id, key: storageId };
}

/** The bytes at `key` in a store of `kind`, or `null` if none are. */
async function bytesAt(h: Harness, kind: Kind, key: string) {
  if (kind === "s3") {
    const body = h.fake.objects.get(key)?.body;
    return body === undefined ? null : new TextDecoder().decode(body);
  }
  const read = async (ctx: AppCtx) =>
    (await (await ctx.storage.get(key))?.text()) ?? null;
  return kind === "app"
    ? await inApp(h, read)
    : await h.inComponent<string | null>(read as never);
}

/** What the usage table counts for `store`. */
const usageOf = async (h: Harness, store: string) => {
  const u = (await h.rows("usage")).find((r) => r.store === store);
  return { bytes: u?.bytes ?? 0, count: u?.count ?? 0 };
};

/** The rows (any store, any status but a tombstone) whose key is `key`. */
const holders = async (h: Harness, key: string) =>
  (await h.rows("objects")).filter(
    (r) => r.key === key && r.status !== "deleted",
  );

const transfer = (
  h: Harness,
  kind: "copy" | "move",
  id: ObjectId,
  to: string,
) => h.t.run((ctx) => h.objects[kind](ctx, { from: id, to: { store: to } }));

describe.each<[Kind, Kind]>([
  ["app", "s3"],
  ["s3", "app"],
  ["app", "convex"],
  ["convex", "app"],
])("from %s to %s", (from, to) => {
  test("a copy writes the bytes at the destination, verified ready, and leaves the source", async () => {
    const h = stores();
    const src = await readyOf(h, from, "hello");
    const jobId = await transfer(h, "copy", src.id, storeOf[to]);
    await h.settle();
    const copy = (await h.rows("objects")).find(
      (r) => r.store === storeOf[to],
    ) as Row;
    expect(copy).toMatchObject({
      status: "ready",
      origin: "copy",
      size: 5,
      contentType: "text/plain",
    });
    expect(await bytesAt(h, to, copy.key as string)).toBe("hello");
    expect(await h.row(src.id)).toMatchObject({
      status: "ready",
      store: storeOf[from],
      key: src.key,
    });
    expect(await bytesAt(h, from, src.key)).toBe("hello");
    expect(await h.t.run((ctx) => h.objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 1, bytes: 5, failed: 0 },
    });
    // Each store counts its own object.
    expect(await usageOf(h, storeOf[from])).toEqual({ bytes: 5, count: 1 });
    expect(await usageOf(h, storeOf[to])).toEqual({ bytes: 5, count: 1 });
    if (to === "app") {
      expect(await appFileIds(h)).toContain(copy.key);
      expect(await holders(h, copy.key as string)).toHaveLength(1);
    }
  });

  test("a move keeps the id, repoints it to the destination and deletes the source's bytes", async () => {
    const h = stores();
    const src = await readyOf(h, from, "hello");
    await transfer(h, "move", src.id, storeOf[to]);
    await h.settle();
    const moved = await h.row(src.id);
    expect(moved).toMatchObject({ status: "ready", store: storeOf[to] });
    const key = moved?.key as string;
    expect(await bytesAt(h, to, key)).toBe("hello");
    // The source's bytes are deleted once the object is repointed.
    expect(await bytesAt(h, from, src.key)).toBeNull();
    if (from === "app") expect(await appFileIds(h)).toEqual([]);
    if (to === "app") expect(await appFileIds(h)).toEqual([key]);
    // The quota moves with the object.
    expect(await usageOf(h, storeOf[from])).toEqual({ bytes: 0, count: 0 });
    expect(await usageOf(h, storeOf[to])).toEqual({ bytes: 5, count: 1 });
    expect(await holders(h, key)).toMatchObject([{ _id: src.id }]);
  });
});

describe("from one app store to another", () => {
  test("a copy writes a new file: a new storage id, one row per file", async () => {
    const h = stores();
    const src = await readyOf(h, "app", "hello");
    await transfer(h, "copy", src.id, "other");
    await h.settle();
    const copy = (await h.rows("objects")).find(
      (r) => r.store === "other",
    ) as Row;
    expect(copy).toMatchObject({ status: "ready", origin: "copy", size: 5 });
    expect(copy.key).not.toBe(src.key);
    expect(await appFileIds(h)).toEqual([src.key, copy.key].sort());
    expect(await bytesAt(h, "app", copy.key as string)).toBe("hello");
    expect(await holders(h, src.key)).toMatchObject([{ _id: src.id }]);
    expect(await holders(h, copy.key as string)).toMatchObject([
      { _id: copy._id },
    ]);
    expect(await usageOf(h, "files")).toEqual({ bytes: 5, count: 1 });
    expect(await usageOf(h, "other")).toEqual({ bytes: 5, count: 1 });
  });

  test("a move copies the bytes to a new storage id and deletes the source's file once repointed", async () => {
    const h = stores();
    const src = await readyOf(h, "app", "hello");
    await transfer(h, "move", src.id, "other");
    await h.settle();
    const moved = await h.row(src.id);
    expect(moved).toMatchObject({ status: "ready", store: "other" });
    const key = moved?.key as string;
    expect(key).not.toBe(src.key);
    expect(await appFileIds(h)).toEqual([key]);
    expect(await bytesAt(h, "app", key)).toBe("hello");
    expect(await holders(h, key)).toMatchObject([{ _id: src.id }]);
    expect(await usageOf(h, "files")).toEqual({ bytes: 0, count: 0 });
    expect(await usageOf(h, "other")).toEqual({ bytes: 5, count: 1 });
  });
});

describe("a destination app store", () => {
  test("fails a copy over its quota before a byte is written", async () => {
    const h = setup({
      bucket: minio,
      files: { ...app, quota: { perOwner: { bytes: 4 } } },
    });
    serveConvexStorage(h);
    const { id } = await h.ready(
      { store: "bucket", contentType: "text/plain" },
      "hello",
    );
    const jobId = await transfer(h, "copy", id, "files");
    await h.settle();
    expect(await h.rows("jobItems")).toMatchObject([
      {
        status: "failed",
        error: `the owner's quota of 4 bytes in store "files" would be exceeded`,
      },
    ]);
    expect(await h.t.run((ctx) => h.objects.job(ctx, jobId))).toMatchObject({
      progress: { objects: 0, failed: 1 },
    });
    expect(await appFileIds(h)).toEqual([]);
    expect(await usageOf(h, "files")).toEqual({ bytes: 0, count: 0 });
  });

  test("refuses a copy to a key it would choose itself", async () => {
    const h = stores();
    const src = await readyOf(h, "s3", "hello");
    await expect(
      h.t.run((ctx) =>
        h.objects.copy(ctx, {
          from: src.id,
          to: { store: "files", key: "chosen" },
        }),
      ),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "appKeys" },
    });
  });
});

describe("a prefix job on an app store", () => {
  test("refuses a non-empty prefix at the call, KEY_INVALID, with no job; the empty prefix is the whole store", async () => {
    const h = stores();
    const { id, storageId } = await readyIn(h, "files", "hello");
    const prefix = storageId.slice(0, 3);
    const refused = (use: string) => ({
      data: {
        code: "KEY_INVALID",
        message: `invalid prefix: store "files" is on the app's storage, which has no key prefixes: ${use}`,
      },
    });
    await expect(
      h.t.run((ctx) => h.objects.deletePrefix(ctx, { store: "files", prefix })),
    ).rejects.toMatchObject(
      refused("deletePrefix takes only the empty prefix, every object"),
    );
    await expect(
      h.t.run((ctx) =>
        h.objects.copy(ctx, {
          from: { store: "files", prefix },
          to: { store: "other" },
        }),
      ),
    ).rejects.toMatchObject(
      refused("a prefix copy takes only the empty prefix, every object"),
    );
    await expect(
      h.t.run((ctx) =>
        h.objects.move(ctx, {
          from: { store: "files", prefix },
          to: { store: "bucket", keyPrefix: "moved/" },
        }),
      ),
    ).rejects.toMatchObject(
      refused("a prefix move takes only the empty prefix, every object"),
    );
    expect(await h.rows("jobs")).toEqual([]);
    expect(await h.row(id)).toMatchObject({ status: "ready", key: storageId });
    // The empty prefix copies every object.
    await h.t.run((ctx) =>
      h.objects.copy(ctx, {
        from: { store: "files", prefix: "" },
        to: { store: "other" },
      }),
    );
    await h.settle();
    expect(
      (await h.rows("objects")).filter(
        (r) => r.store === "other" && r.status === "ready",
      ),
    ).toHaveLength(1);
  });
});

describe("URL transfers and put", () => {
  /** Serves `url` as the bytes `body` (typed text/plain), and Convex storage. */
  const serving = (h: Harness, url: string, body: string) =>
    serveConvexStorage(h, {
      respond: (u) =>
        u === url
          ? new Response(body, {
              headers: {
                "content-length": String(body.length),
                "content-type": "text/plain",
              },
            })
          : undefined,
    });

  test("copyToUrl streams an app store's file to the URL", async () => {
    const h = stores();
    const src = await readyOf(h, "app", "hello");
    const sent: string[] = [];
    serveConvexStorage(h, {
      respond: async (u, init) => {
        if (u !== "https://backup.example/obj" || init?.method !== "PUT") {
          return undefined;
        }
        sent.push(await new Response(init.body as BodyInit).text());
        return new Response(null, { status: 200 });
      },
    });
    const jobId = await h.t.action((ctx) =>
      h.objects.copyToUrl(ctx, src.id, {
        url: "https://backup.example/obj",
      }),
    );
    expect(sent).toEqual(["hello"]);
    expect(await h.t.run((ctx) => h.objects.job(ctx, jobId))).toMatchObject({
      kind: "copyToUrl",
      status: "done",
      progress: { objects: 1, bytes: 5 },
    });
    expect(await appFileIds(h)).toEqual([src.key]);
  });

  test("createFromUrl into an app store writes a new file of the app's and counts it", async () => {
    const h = stores();
    serving(h, "https://source.example/a.txt", "fresh");
    const { id } = await h.t.action((ctx) =>
      h.objects.createFromUrl(ctx, {
        store: "files",
        owner: "user_1",
        url: "https://source.example/a.txt",
        contentType: "text/plain",
      }),
    );
    const row = await h.row(id);
    expect(row).toMatchObject({ status: "ready", origin: "url", size: 5 });
    expect(await appFileIds(h)).toEqual([row?.key]);
    expect(await bytesAt(h, "app", row?.key as string)).toBe("fresh");
    expect(await usageOf(h, "files")).toEqual({ bytes: 5, count: 1 });
    await h.settle();
    expect(script.uploaded).toMatchObject([{ id, replaced: false }]);
  });

  test("restoreFromUrl into an app store moves the object to a new file and deletes the old one", async () => {
    const h = stores();
    const src = await readyOf(h, "app", "hello");
    serving(h, "https://backup.example/a.txt", "again!");
    await h.t.action((ctx) =>
      h.objects.restoreFromUrl(ctx, src.id, {
        url: "https://backup.example/a.txt",
      }),
    );
    const row = await h.row(src.id);
    expect(row).toMatchObject({ status: "ready", store: "files", size: 6 });
    const key = row?.key as string;
    expect(key).not.toBe(src.key);
    await h.settle();
    expect(await appFileIds(h)).toEqual([key]);
    expect(await bytesAt(h, "app", key)).toBe("again!");
    expect(await usageOf(h, "files")).toEqual({ bytes: 6, count: 1 });
  });

  test("a restore into an app store that fails after recording its new file deletes that file", async () => {
    const h = stores();
    const src = await readyOf(h, "app", "hello");
    // The backend keeps fewer bytes than were sent: the HEAD after the
    // write finds the wrong size, once the new file is recorded.
    serveConvexStorage(h, {
      stored: (sent) => sent.slice(0, 3),
      respond: (u) =>
        u === "https://backup.example/a.txt"
          ? new Response("again!", {
              headers: {
                "content-length": "6",
                "content-type": "text/plain",
              },
            })
          : undefined,
    });
    await expect(
      h.t.action((ctx) =>
        h.objects.restoreFromUrl(ctx, src.id, {
          url: "https://backup.example/a.txt",
        }),
      ),
    ).rejects.toMatchObject({
      data: { code: "PROVIDER", message: "3 bytes arrived, 6 expected" },
    });
    expect(await h.row(src.id)).toMatchObject({
      status: "ready",
      key: src.key,
      failure: "the replace failed: 3 bytes arrived, 6 expected",
    });
    // The new file was recorded (`restoreKey`) before the HEAD found it
    // short: the component wrote it, so it is deleted.
    const [item] = await h.rows("jobItems");
    const written = item?.destKey as string;
    expect(written).not.toBe(src.key);
    expect(await appFileIds(h)).toEqual([src.key, written].sort());
    await h.advance(2 * 24 * 3_600_000);
    expect(await appFileIds(h)).toEqual([src.key]);
    expect(await bytesAt(h, "app", src.key)).toBe("hello");
  });

  test("put into an app store writes a new file of the app's, verified ready", async () => {
    const h = stores();
    const id = await h.t.action((ctx) =>
      h.objects.put(ctx, {
        store: "files",
        owner: "user_1",
        contentType: "text/plain",
        body: "hello",
      }),
    );
    const row = await h.row(id);
    expect(row).toMatchObject({ status: "ready", origin: "put", size: 5 });
    expect(await appFileIds(h)).toEqual([row?.key]);
    expect(await bytesAt(h, "app", row?.key as string)).toBe("hello");
    expect(await usageOf(h, "files")).toEqual({ bytes: 5, count: 1 });
    await h.settle();
    expect(script.uploaded).toMatchObject([{ id, replaced: false }]);
  });
});
