/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createFakeAdapter } from "../../src/providers/fake.js";
import { capabilitiesOf, PRESETS } from "../../src/providers/presets.js";
import {
  registerAdapter,
  resetAdapters,
} from "../../src/providers/registry.js";
import type { ObjectInfo, StoreConfig } from "../../src/shared/types.js";
import { register } from "../../src/test.js";
import { clock, NOW } from "../../test/harness.js";
import { api, components, internal } from "./_generated/api.js";
import { FILE_NAME_PROVIDERS } from "./fileNames.js";
import schema from "./schema.js";

const modules = import.meta.glob(["./**/*.*s", "!./**/*.test.ts"]);

const LOCAL = "http://127.0.0.1:19100";
const MAXIO = "http://127.0.0.1:19200";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  // Read when `objects.ts` is first loaded: `local` and the optional `maxio`.
  vi.stubEnv("LOCAL_S3_ENDPOINT", LOCAL);
  vi.stubEnv("LOCAL_S3_BUCKET", "co-test");
  vi.stubEnv("LOCAL_S3_ACCESS_KEY", "local-access-key");
  vi.stubEnv("LOCAL_S3_SECRET_KEY", "local-secret-key");
  vi.stubEnv("MAXIO_ENDPOINT", MAXIO);
  vi.stubEnv("MAXIO_BUCKET", "co-test");
  vi.stubEnv("MAXIO_ACCESS_KEY", "maxio-access-key");
  vi.stubEnv("MAXIO_SECRET_KEY", "maxio-secret-key");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetAdapters();
});

function setup() {
  const local = createFakeAdapter();
  const maxio = createFakeAdapter();
  registerAdapter("s3", local);
  registerAdapter("s3", maxio, { endpoint: MAXIO });
  const t = convexTest(schema, modules);
  register(t, "objects");
  const { settle } = clock(t);
  const user1 = t.withIdentity({ subject: "user-1" });
  const user2 = t.withIdentity({ subject: "user-2" });
  const info = (id: string) =>
    t.run(
      async (ctx) =>
        (await ctx.runQuery(components.objects.queries.get, {
          ref: id,
        })) as ObjectInfo | null,
    );
  /** user-1's `ready` object on `local`: started, bytes sent, finished, verified. */
  const ready = async (body = "hello") => {
    const { id, target } = await user1.action(api.uploads.startUpload, {
      store: "local",
      contentType: "text/plain",
      size: body.length,
      filename: "hello.txt",
    });
    expect(target.kind).toBe("put");
    const key = (await info(id))?.key as string;
    // As the browser's PUT to the signed URL would.
    await local.put({}, key, body, {
      contentLength: body.length,
      contentType: "text/plain",
    });
    await user1.mutation(api.uploads.finishUpload, { id });
    await settle();
    return { id, key };
  };
  return { t, local, maxio, settle, user1, user2, info, ready };
}

describe("example uploads", () => {
  test("start, send, finish, then a download link for the owner", async () => {
    const { user1, info, ready } = setup();
    const { id } = await ready();
    expect(await info(id)).toMatchObject({
      status: "ready",
      owner: "user-1",
      store: "local",
      metadata: { filename: "hello.txt" },
    });
    const link = await user1.query(api.uploads.downloadUrl, { id, at: NOW });
    expect(link).toMatch(/^fake:\/\/get\//);
    const mine = await user1.query(api.uploads.listMine, {
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(mine.page.map((o) => o.id)).toEqual([id]);
  });

  test("an unauthenticated caller is refused by every function", async () => {
    const { t, info, ready } = setup();
    const { id } = await ready();
    await expect(
      t.action(api.uploads.startUpload, {
        store: "local",
        contentType: "text/plain",
        size: 5,
      }),
    ).rejects.toThrow(/sign in/);
    await expect(
      t.query(api.uploads.downloadUrl, { id, at: NOW }),
    ).rejects.toThrow(/sign in/);
    await expect(
      t.query(api.uploads.listMine, {
        paginationOpts: { numItems: 10, cursor: null },
      }),
    ).rejects.toThrow(/sign in/);
    await expect(t.mutation(api.uploads.finishUpload, { id })).rejects.toThrow(
      /sign in/,
    );
    await expect(t.mutation(api.uploads.remove, { id })).rejects.toThrow(
      /sign in/,
    );
    await expect(
      t.mutation(api.uploads.moveTo, { id, store: "maxio" }),
    ).rejects.toThrow(/sign in/);
    expect(await info(id)).toMatchObject({ status: "ready", store: "local" });
  });

  test("another user can't read, list, finish, delete or move the object", async () => {
    const { user2, info, ready } = setup();
    const { id } = await ready();
    expect(
      await user2.query(api.uploads.downloadUrl, { id, at: NOW }),
    ).toBeNull();
    const theirs = await user2.query(api.uploads.listMine, {
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(theirs.page).toEqual([]);
    await expect(
      user2.mutation(api.uploads.finishUpload, { id }),
    ).rejects.toThrow(/not found/);
    await expect(user2.mutation(api.uploads.remove, { id })).rejects.toThrow(
      /not found/,
    );
    await expect(
      user2.mutation(api.uploads.moveTo, { id, store: "maxio" }),
    ).rejects.toThrow(/not found/);
    expect(await info(id)).toMatchObject({ status: "ready", store: "local" });
  });

  test("the owner deletes the object", async () => {
    const { user1, local, settle, info, ready } = setup();
    const { id, key } = await ready();
    await user1.mutation(api.uploads.remove, { id });
    await settle();
    expect(await info(id)).toMatchObject({ status: "deleted" });
    expect(local.objects.has(key)).toBe(false);
    expect(
      await user1.query(api.uploads.downloadUrl, { id, at: NOW }),
    ).toBeNull();
  });

  test("moveTo keeps the id and the bytes, in the other store", async () => {
    const { user1, maxio, settle, info, ready } = setup();
    const { id } = await ready("moving bytes");
    await user1.mutation(api.uploads.moveTo, { id, store: "maxio" });
    await settle();
    const moved = await info(id);
    expect(moved).toMatchObject({ id, store: "maxio", status: "ready" });
    expect(
      new TextDecoder().decode(maxio.objects.get(moved?.key as string)?.body),
    ).toBe("moving bytes");
    expect(await user1.query(api.uploads.downloadUrl, { id, at: NOW })).toMatch(
      /^fake:\/\/get\//,
    );
  });

  test("a file past the multipart threshold gets a URL per part", async () => {
    const { user1 } = setup();
    const { target } = await user1.action(api.uploads.startUpload, {
      store: "local",
      contentType: "video/mp4",
      size: 40 * 1024 ** 2,
    });
    expect(target.kind).toBe("multipart");
    expect(target.kind === "multipart" && target.parts.length).toBe(5);
  });

  test("stores lists the declared stores", async () => {
    const { t } = setup();
    expect(await t.query(api.uploads.stores, {})).toEqual([
      "local",
      "convex",
      "app",
      "maxio",
    ]);
  });

  test("fileNameStores lists only the stores that can name a download", async () => {
    const { t } = setup();
    // MinIO has responseOverrides; Convex storage and MaxIO don't.
    expect(await t.query(api.uploads.fileNameStores, {})).toEqual(["local"]);
  });

  test("the providers it trusts with a file name are exactly those with responseOverrides", () => {
    for (const provider of [...Object.keys(PRESETS), "convex", "app"]) {
      const caps = capabilitiesOf({
        provider,
        bucket: "b",
        accountId: "a",
        endpoint: "https://s3.example.com",
        region: "r",
      } as StoreConfig);
      expect(FILE_NAME_PROVIDERS.has(provider), provider).toBe(
        caps.responseOverrides,
      );
    }
  });
});

describe("probes", () => {
  test("putListCopyDelete refuses a store on either Convex file storage up front, naming which", async () => {
    const { t } = setup();
    await expect(
      t.action(internal.probes.putListCopyDelete, { store: "convex" }),
    ).rejects.toThrow(
      /putListCopyDelete is for S3 stores only .*"convex" is the component's Convex file storage$/,
    );
    await expect(
      t.action(internal.probes.putListCopyDelete, { store: "app" }),
    ).rejects.toThrow(
      /putListCopyDelete is for S3 stores only .*"app" is the app's own Convex file storage$/,
    );
    await expect(
      t.action(internal.probes.putListCopyDelete, { store: "nope" }),
    ).rejects.toThrow(/no store "nope"/);
  });
});
