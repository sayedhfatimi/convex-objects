/// <reference types="vite/client" />
import { makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import appSchema from "../../test/app/schema.js";
import { resetScript, script } from "../../test/app/script.js";
import { Objects, type ObjectsOptions } from "../client/index.js";
import type { ObjectId, ObjectStatus } from "../shared/types.js";
import { register } from "../test.js";

const appModules = import.meta.glob("../../test/app/**/*.*s");

const credentials = makeFunctionReference<"query">(
  "credentials:get",
) as unknown as ObjectsOptions["credentials"];

/** On a bucket boundary: `floor(NOW / 5 min) * 5 min === NOW`. */
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const BUCKET = 300_000;
const WEEK = 604_800;

type RowFields = {
  store: string;
  key?: string;
  tenant?: string;
  status: ObjectStatus;
  contentDisposition?: string;
};
type Ctx = {
  db: { insert(table: string, doc: Record<string, unknown>): Promise<string> };
  storage: {
    store(blob: Blob): Promise<string>;
    delete(id: string): Promise<void>;
  };
};
type InComponent = {
  runInComponent<T>(path: string, fn: (ctx: Ctx) => Promise<T>): Promise<T>;
};

function setup(stores: ObjectsOptions["stores"]) {
  const t = convexTest(appSchema, appModules);
  const component = register(t, "objects");
  const objects = new Objects(component, { credentials, stores });
  const inComponent = <T>(fn: (ctx: Ctx) => Promise<T>) =>
    (t as unknown as InComponent).runInComponent("objects", fn);
  /** Inserts register rows as they would be after an upload, ids in order. */
  const insert = (rows: RowFields[]) =>
    inComponent(async (ctx) => {
      const ids: ObjectId[] = [];
      for (const fields of rows) {
        ids.push(
          (await ctx.db.insert("objects", {
            owner: "o",
            origin: "upload",
            configHash: "h",
            createdAt: NOW,
            ...fields,
          })) as ObjectId,
        );
      }
      return ids;
    });
  const ready = async (key: string, store = "files") =>
    (await insert([{ store, key, status: "ready" }]))[0] as ObjectId;
  return { t, objects, inComponent, insert, ready };
}

const minio = {
  provider: "minio" as const,
  endpoint: "http://127.0.0.1:9000",
  bucket: "bkt",
};
const maxio = { ...minio, provider: "maxio" as const };
const b2 = { provider: "b2" as const, region: "us-west-004", bucket: "bkt" };

const params = (url: string | null) => {
  if (url === null) throw new Error("expected a link, got null");
  return new URL(url).searchParams;
};
const expiresOf = (url: string | null) =>
  Number(params(url).get("X-Amz-Expires"));
/** `X-Amz-Date` (`YYYYMMDDTHHMMSSZ`) in ms. */
const signedAtOf = (url: string | null) => {
  const d = params(url).get("X-Amz-Date") ?? "";
  return Date.UTC(
    Number(d.slice(0, 4)),
    Number(d.slice(4, 6)) - 1,
    Number(d.slice(6, 8)),
    Number(d.slice(9, 11)),
    Number(d.slice(11, 13)),
    Number(d.slice(13, 15)),
  );
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("downloadUrl", () => {
  test("a ready object gets a signed GET for its key, valid for at least the ttl", async () => {
    const { t, objects, ready } = setup({ files: minio });
    const id = await ready("u/report one.pdf");
    const url = await t.run((ctx) => objects.downloadUrl(ctx, id));
    if (url === null) throw new Error("expected a link");
    const u = new URL(url);
    expect(u.origin).toBe("http://127.0.0.1:9000");
    expect(u.pathname).toBe("/bkt/u/report%20one.pdf");
    // linkTtl defaults to 1 h; the bucket's 5 minutes are added on top.
    expect(expiresOf(url)).toBe(3600 + 300);
    expect(expiresOf(url)).toBeGreaterThanOrEqual(3600);
    expect(signedAtOf(url)).toBe(NOW);
    expect(u.searchParams.get("X-Amz-Credential")).toMatch(
      /^AKIATESTACCESSKEY\//,
    );

    const short = await t.run((ctx) =>
      objects.downloadUrl(ctx, id, { ttl: "10m" }),
    );
    expect(expiresOf(short)).toBe(600 + 300);
  });

  test("the credentials handle is called with purpose download and the row's tenant", async () => {
    const { t, objects, insert } = setup({ files: minio });
    const [id] = await insert([
      { store: "files", key: "a.txt", tenant: "org_1", status: "ready" },
    ]);
    await t.run((ctx) => objects.downloadUrl(ctx, id as ObjectId));
    expect(script.calls).toEqual([
      { store: "files", tenant: "org_1", purpose: "download" },
    ]);
  });

  test("two calls in one bucket return the identical URL", async () => {
    const { t, objects, ready } = setup({ files: minio });
    const id = await ready("a.txt");
    const first = await t.run((ctx) => objects.downloadUrl(ctx, id));
    vi.setSystemTime(NOW + BUCKET - 1);
    const second = await t.run((ctx) => objects.downloadUrl(ctx, id));
    expect(second).toBe(first);
  });

  test("link signed at bucket B is valid for ttl after the last bucket the caller asked for", async () => {
    const { t, objects, ready } = setup({ files: minio });
    const id = await ready("a.txt");
    const ttl = 900;
    // A page passes its coarse clock `at`, which picks the bucket over the
    // query's own clock (within five minutes of it).
    vi.setSystemTime(NOW + BUCKET / 2);
    const urls: (string | null)[] = [];
    for (const at of [NOW, NOW + 1, NOW + BUCKET / 2, NOW + BUCKET - 1]) {
      const url = await t.run((ctx) =>
        objects.downloadUrl(ctx, id, { ttl, at }),
      );
      expect(signedAtOf(url)).toBe(NOW);
      expect(signedAtOf(url) + expiresOf(url) * 1000).toBeGreaterThanOrEqual(
        at + ttl * 1000,
      );
      urls.push(url);
    }
    expect(new Set(urls).size).toBe(1);
  });

  test("two different at values in different buckets give different URLs", async () => {
    const { t, objects, ready } = setup({ files: minio });
    const id = await ready("a.txt");
    const one = await t.run((ctx) =>
      objects.downloadUrl(ctx, id, { at: NOW + BUCKET - 1 }),
    );
    const two = await t.run((ctx) =>
      objects.downloadUrl(ctx, id, { at: NOW + BUCKET }),
    );
    expect(two).not.toBe(one);
    expect(signedAtOf(two)).toBe(NOW + BUCKET);
    // Without `at`, the query's clock picks the bucket.
    vi.setSystemTime(NOW + BUCKET + 7);
    expect(await t.run((ctx) => objects.downloadUrl(ctx, id))).toBe(two);
  });

  test("an at far from the query's clock is clamped to within one bucket of it", async () => {
    const { t, objects, ready } = setup({ files: minio });
    const id = await ready("a.txt");
    const now = NOW + 1234;
    vi.setSystemTime(now);
    const DAY = 24 * 3600 * 1000;
    const ahead = await t.run((ctx) =>
      objects.downloadUrl(ctx, id, { at: now + DAY }),
    );
    expect(signedAtOf(ahead)).toBe(
      Math.floor((now + BUCKET) / BUCKET) * BUCKET,
    );
    const behind = await t.run((ctx) =>
      objects.downloadUrl(ctx, id, { at: now - DAY }),
    );
    expect(signedAtOf(behind)).toBe(
      Math.floor((now - BUCKET) / BUCKET) * BUCKET,
    );
    // An `at` in the current bucket is used as is.
    const inBucket = await t.run((ctx) =>
      objects.downloadUrl(ctx, id, { at: NOW + BUCKET - 1 }),
    );
    expect(inBucket).toBe(await t.run((ctx) => objects.downloadUrl(ctx, id)));
    expect(signedAtOf(inBucket)).toBe(NOW);
  });

  test("at the maxLinkTtl cap the clamp wins: up to five minutes less than ttl from the bucket's end", async () => {
    const { t, objects, ready } = setup({ files: minio });
    const id = await ready("a.txt");
    const at = NOW + BUCKET - 1;
    vi.setSystemTime(at);
    const url = await t.run((ctx) =>
      objects.downloadUrl(ctx, id, { ttl: WEEK, at }),
    );
    expect(signedAtOf(url)).toBe(NOW);
    expect(expiresOf(url)).toBe(WEEK);
    // Read at the bucket's last moment, the link has WEEK − 300 s + 1 ms left.
    const remaining = signedAtOf(url) + expiresOf(url) * 1000 - at;
    expect(remaining).toBe(WEEK * 1000 - BUCKET + 1);
  });

  test("a 7-day ttl is capped at 604 800 and still signs", async () => {
    const { t, objects, ready } = setup({
      files: minio,
      long: { ...minio, linkTtl: "30d" },
    });
    const id = await ready("a.txt");
    const week = await t.run((ctx) =>
      objects.downloadUrl(ctx, id, { ttl: WEEK }),
    );
    expect(expiresOf(week)).toBe(WEEK);
    const month = await t.run((ctx) =>
      objects.downloadUrl(ctx, id, { ttl: "30d" }),
    );
    expect(expiresOf(month)).toBe(WEEK);
    // A store default over the provider's limit is capped the same way.
    const longId = await ready("b.txt", "long");
    const byDefault = await t.run((ctx) => objects.downloadUrl(ctx, longId));
    expect(expiresOf(byDefault)).toBe(WEEK);
  });

  test("a ttl that isn't a positive whole number of seconds throws", async () => {
    const { t, objects, ready } = setup({ files: minio });
    const id = await ready("a.txt");
    await expect(
      t.run((ctx) => objects.downloadUrl(ctx, id, { ttl: 0 })),
    ).rejects.toThrow(/whole number of seconds/);
    await expect(
      t.run((ctx) => objects.downloadUrl(ctx, id, { ttl: 1.5 })),
    ).rejects.toThrow(/whole number of seconds/);
  });

  test("pending, replacing, failed, deleting, deleted and unregistered refs get null", async () => {
    const { t, objects, insert } = setup({ files: minio });
    const statuses: ObjectStatus[] = [
      "pending",
      "replacing",
      "failed",
      "deleting",
      "deleted",
    ];
    const ids = await insert(
      statuses.map((status, i) => ({ store: "files", key: `k${i}`, status })),
    );
    for (const id of ids) {
      expect(await t.run((ctx) => objects.downloadUrl(ctx, id))).toBeNull();
    }
    expect(
      await t.run((ctx) => objects.downloadUrls(ctx, ids as ObjectId[])),
    ).toEqual(ids.map(() => null));
    expect(
      await t.run((ctx) =>
        objects.downloadUrl(ctx, { store: "files", key: "nope.txt" }),
      ),
    ).toBeNull();
    expect(
      await t.run((ctx) => objects.downloadUrl(ctx, "not-an-id" as ObjectId)),
    ).toBeNull();
    // Nothing needed signing.
    expect(script.calls).toHaveLength(0);
  });

  test("{ store, key } refs resolve like ids, within their tenant", async () => {
    const { t, objects, insert } = setup({ files: minio });
    const [id] = await insert([
      { store: "files", key: "t/a.txt", tenant: "org_1", status: "ready" },
    ]);
    const byId = await t.run((ctx) => objects.downloadUrl(ctx, id as ObjectId));
    const byKey = await t.run((ctx) =>
      objects.downloadUrl(ctx, {
        store: "files",
        key: "t/a.txt",
        tenant: "org_1",
      }),
    );
    expect(byKey).toBe(byId);
    expect(byKey).not.toBeNull();
    // Another tenant (or none) can't reach it by key.
    for (const tenant of ["org_2", undefined]) {
      expect(
        await t.run((ctx) =>
          objects.downloadUrl(ctx, {
            store: "files",
            key: "t/a.txt",
            ...(tenant === undefined ? {} : { tenant }),
          }),
        ),
      ).toBeNull();
    }
  });

  test("a row whose store is missing from the caller's config gets null", async () => {
    const { t, objects, ready } = setup({ files: minio });
    const id = await ready("a.txt", "retired");
    expect(await t.run((ctx) => objects.downloadUrl(ctx, id))).toBeNull();
    expect(
      await t.run((ctx) =>
        objects.downloadUrl(ctx, { store: "retired", key: "a.txt" }),
      ),
    ).toBeNull();
    expect(script.calls).toEqual([]);
  });

  test("filename and disposition become response-content-disposition", async () => {
    const { t, objects, ready } = setup({ files: minio });
    const id = await ready("a.bin");
    const url = await t.run((ctx) =>
      objects.downloadUrl(ctx, id, { filename: "résumé.pdf" }),
    );
    expect(params(url).get("response-content-disposition")).toBe(
      `attachment; filename="r_sum_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`,
    );
    const inline = await t.run((ctx) =>
      objects.downloadUrl(ctx, id, { disposition: "inline" }),
    );
    expect(params(inline).get("response-content-disposition")).toBe("inline");
  });

  test("filename on a MaxIO store throws CAPABILITY responseOverrides", async () => {
    const { t, objects, ready } = setup({ files: maxio });
    const id = await ready("a.bin");
    await expect(
      t.run((ctx) => objects.downloadUrl(ctx, id, { filename: "a.pdf" })),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "responseOverrides" },
    });
    await expect(
      t.run((ctx) => objects.downloadUrl(ctx, id, { disposition: "inline" })),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "responseOverrides" },
    });
    // Without overrides it signs.
    expect(await t.run((ctx) => objects.downloadUrl(ctx, id))).not.toBeNull();
  });

  test("without responseOverrides, a stored Content-Disposition is served as is and only a different one throws", async () => {
    const { t, objects, insert } = setup({ files: b2 });
    const stored = `attachment; filename="a.pdf"; filename*=UTF-8''a.pdf`;
    const [id] = await insert([
      {
        store: "files",
        key: "a.bin",
        status: "ready",
        contentDisposition: stored,
      },
    ]);
    const plain = await t.run((ctx) =>
      objects.downloadUrl(ctx, id as ObjectId),
    );
    const same = await t.run((ctx) =>
      objects.downloadUrl(ctx, id as ObjectId, { filename: "a.pdf" }),
    );
    expect(same).toBe(plain);
    expect(params(same).has("response-content-disposition")).toBe(false);
    await expect(
      t.run((ctx) =>
        objects.downloadUrl(ctx, id as ObjectId, { filename: "b.pdf" }),
      ),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "responseOverrides" },
    });
  });

  test("a Convex store returns its serving URL, and throws CAPABILITY expiringLinks for a ttl", async () => {
    const { t, objects, inComponent, ready } = setup({
      media: { provider: "convex" },
    });
    const storageId = await inComponent((ctx) =>
      ctx.storage.store(new Blob(["hello"])),
    );
    const id = await ready(storageId, "media");
    const url = await t.run((ctx) => objects.downloadUrl(ctx, id));
    expect(url).toEqual(expect.any(String));
    expect(url).not.toMatch(/X-Amz-/);
    await expect(
      t.run((ctx) => objects.downloadUrl(ctx, id, { ttl: 60 })),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "expiringLinks" },
    });
    await expect(
      t.run((ctx) => objects.downloadUrl(ctx, id, { filename: "a.txt" })),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "responseOverrides" },
    });
    // Convex storage needs no credentials.
    expect(script.calls).toEqual([]);
  });
  test("a ready Convex row whose file is gone gets null", async () => {
    const { t, objects, inComponent, ready } = setup({
      media: { provider: "convex" },
    });
    const [kept, gone] = await inComponent(async (ctx) => [
      await ctx.storage.store(new Blob(["kept"])),
      await ctx.storage.store(new Blob(["gone"])),
    ]);
    const keptId = await ready(kept as string, "media");
    const goneId = await ready(gone as string, "media");
    await inComponent((ctx) => ctx.storage.delete(gone as string));
    expect(await t.run((ctx) => objects.downloadUrl(ctx, goneId))).toBeNull();
    const urls = await t.run((ctx) =>
      objects.downloadUrls(ctx, [keptId, goneId, keptId]),
    );
    expect(urls[0]).toEqual(expect.any(String));
    expect(urls[1]).toBeNull();
    expect(urls[2]).toBe(urls[0]);
    // A capability error on the same row is still thrown.
    await expect(
      t.run((ctx) => objects.downloadUrl(ctx, goneId, { ttl: 60 })),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "expiringLinks" },
    });
  });
});

describe("downloadUrls", () => {
  test("365 refs with 10 unregistered return 10 nulls in place, signed with one client", async () => {
    const { t, objects, insert } = setup({ files: minio });
    const days = Array.from({ length: 365 }, (_, i) => `day/${i}.parquet`);
    const missing = new Set(days.filter((_, i) => i % 36 === 5).slice(0, 10));
    expect(missing.size).toBe(10);
    await insert(
      days
        .filter((key) => !missing.has(key))
        .map((key) => ({ store: "files", key, status: "ready" as const })),
    );
    const urls = await t.run((ctx) =>
      objects.downloadUrls(
        ctx,
        days.map((key) => ({ store: "files", key })),
        { at: NOW },
      ),
    );
    expect(urls).toHaveLength(365);
    days.forEach((key, i) => {
      if (missing.has(key)) {
        expect(urls[i]).toBeNull();
      } else {
        expect(new URL(urls[i] ?? "").pathname).toBe(`/bkt/${key}`);
      }
    });
    expect(urls.filter((u) => u === null)).toHaveLength(10);
    expect(script.calls).toEqual([
      { store: "files", tenant: null, purpose: "download" },
    ]);
  });

  test("takes at most 500 refs in one query", async () => {
    const { t, objects } = setup({ files: minio });
    const refs = Array.from({ length: 501 }, (_, i) => ({
      store: "files",
      key: `k${i}`,
    }));
    await expect(
      t.run((ctx) => objects.downloadUrls(ctx, refs)),
    ).rejects.toThrow(/at most 500/);
  });

  test("from an action, a longer list is split into queries of 500", async () => {
    const { t, objects, insert } = setup({ files: minio });
    const keys = Array.from({ length: 1001 }, (_, i) => `k${i}`);
    await insert(
      [0, 500, 1000].map((i) => ({
        store: "files",
        key: `k${i}`,
        status: "ready" as const,
      })),
    );
    const urls = await t.run((ctx) =>
      objects.downloadUrls(
        // The client tells an action by its `runAction`.
        {
          runQuery: ctx.runQuery,
          runMutation: ctx.runMutation,
          runAction() {
            throw new Error("unused");
          },
        } as never,
        keys.map((key) => ({ store: "files", key })),
      ),
    );
    expect(urls).toHaveLength(1001);
    expect(urls.flatMap((u, i) => (u === null ? [] : [i]))).toEqual([
      0, 500, 1000,
    ]);
    // Each chunk signs with its own credentials call, all in one bucket.
    expect(script.calls).toHaveLength(3);
    expect(new Set(urls.filter((u) => u !== null).map(signedAtOf))).toEqual(
      new Set([NOW]),
    );
  });

  test("refs across stores and tenants each use their own store's credentials", async () => {
    const { t, objects, insert } = setup({ a: minio, b: minio });
    const ids = await insert([
      { store: "a", key: "1", status: "ready" },
      { store: "b", key: "2", status: "ready", tenant: "org_1" },
      { store: "a", key: "3", status: "ready" },
    ]);
    const urls = await t.run((ctx) => objects.downloadUrls(ctx, ids));
    expect(urls.map((u) => new URL(u ?? "").pathname)).toEqual([
      "/bkt/1",
      "/bkt/2",
      "/bkt/3",
    ]);
    expect(script.calls).toEqual([
      { store: "a", tenant: null, purpose: "download" },
      { store: "b", tenant: "org_1", purpose: "download" },
    ]);
  });
});

describe("publicUrl", () => {
  test("returns publicBaseUrl plus the encoded key, unsigned", async () => {
    const { t, objects, ready } = setup({
      files: { ...minio, publicBaseUrl: "https://cdn.example.com/" },
    });
    const key = "voices/venue=x/a b+ü.mp3";
    const id = await ready(key);
    const url = await t.run((ctx) => objects.publicUrl(ctx, id));
    expect(url).toBe(
      "https://cdn.example.com/voices/venue%3Dx/a%20b%2B%C3%BC.mp3",
    );
    expect(
      decodeURIComponent(new URL(url ?? "").pathname.slice(1)).normalize(),
    ).toBe(key);
    expect(
      await t.run((ctx) => objects.publicUrl(ctx, { store: "files", key })),
    ).toBe(url);
    expect(script.calls).toEqual([]);
  });

  test("unregistered, not-ready and replacing refs get null", async () => {
    const { t, objects, insert } = setup({
      files: { ...minio, publicBaseUrl: "https://cdn.example.com" },
    });
    const [pending, replacing] = await insert([
      { store: "files", key: "p.txt", status: "pending" },
      { store: "files", key: "r.txt", status: "replacing" },
    ]);
    expect(
      await t.run((ctx) => objects.publicUrl(ctx, pending as ObjectId)),
    ).toBeNull();
    expect(
      await t.run((ctx) => objects.publicUrl(ctx, replacing as ObjectId)),
    ).toBeNull();
    expect(
      await t.run((ctx) =>
        objects.publicUrl(ctx, { store: "files", key: "nope.txt" }),
      ),
    ).toBeNull();
  });

  test("a store without publicBaseUrl throws CAPABILITY publicUrls", async () => {
    const { t, objects, inComponent, ready } = setup({
      files: minio,
      media: { provider: "convex" },
    });
    const id = await ready("a.txt");
    await expect(
      t.run((ctx) => objects.publicUrl(ctx, id)),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "publicUrls" },
    });
    const storageId = await inComponent((ctx) =>
      ctx.storage.store(new Blob(["x"])),
    );
    const media = await ready(storageId, "media");
    await expect(
      t.run((ctx) => objects.publicUrl(ctx, media)),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "publicUrls" },
    });
  });
});
