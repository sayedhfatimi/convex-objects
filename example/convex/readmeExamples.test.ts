/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createFakeAdapter } from "../../src/providers/fake.js";
import {
  registerAdapter,
  resetAdapters,
} from "../../src/providers/registry.js";
import type {
  ObjectId,
  ObjectInfo,
  UploadTarget,
} from "../../src/shared/types.js";
import { register } from "../../src/test.js";
import { clock, NOW } from "../../test/harness.js";
import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import {
  credentialCache,
  files,
  jobs,
  members,
  objects,
  userFiles,
} from "./readmeExamples.js";
import exampleSchema from "./schema.js";

const modules = import.meta.glob(["./**/*.*s", "!./**/*.test.ts"]);

// The docs' tables, next to the example app's own.
const schema = defineSchema({
  ...exampleSchema.tables,
  files,
  members,
  jobs,
  credentialCache,
  userFiles,
});

const HOUR = 3_600_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("R2_ACCESS_KEY_ID", "r2-key");
  vi.stubEnv("R2_SECRET_ACCESS_KEY", "r2-secret");
  vi.stubEnv("B2_KEY_ID", "b2-key");
  vi.stubEnv("B2_APPLICATION_KEY", "b2-secret");
  vi.stubEnv(
    "TENANT_BUCKETS",
    JSON.stringify({
      acme: { bucket: "acme-files", accessKeyId: "a", secretAccessKey: "a" },
      globex: {
        bucket: "globex-files",
        accessKeyId: "g",
        secretAccessKey: "g",
      },
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetAdapters();
});

type InComponent = {
  runInComponent<T>(
    path: string,
    fn: (ctx: {
      storage: { store(blob: Blob): Promise<string> };
    }) => Promise<T>,
  ): Promise<T>;
};

/** The key a fake single-PUT target writes: `fake://put/<key>?…`. */
function keyOf(target: UploadTarget): string {
  if (target.kind !== "put") throw new Error(`a ${target.kind} target`);
  const path = target.url.slice("fake://put/".length).split("?")[0] ?? "";
  return path.split("/").map(decodeURIComponent).join("/");
}

function setup() {
  const fake = createFakeAdapter();
  registerAdapter("s3", fake);
  const t = convexTest(schema, modules);
  register(t, "docs");
  const { settle, advance } = clock(t, "docs");
  const as = (who: string) =>
    t.withIdentity({ subject: who, tokenIdentifier: `iss|${who}` });
  const ann = as("ann");
  const bob = as("bob");
  const info = (id: string) =>
    t.run(async (ctx) => await objects.get(ctx, id as ObjectId));
  /** As the browser's PUT to the signed URL would. */
  const send = (target: UploadTarget, body: string, contentType: string) =>
    fake.put({}, keyOf(target), body, {
      contentLength: body.length,
      contentType,
    });
  /** Ann's `ready` file in `uploads`. */
  const annFile = async (body = "hello") => {
    const { id, target } = await ann.mutation(api.readmeExamples.startUpload, {
      contentType: "text/plain",
      size: body.length,
    });
    await send(target, body, "text/plain");
    await ann.mutation(api.readmeExamples.finishUpload, { id });
    await settle();
    return id;
  };
  const join = (who: string, tenant: string) =>
    t.run(async (ctx) => {
      await ctx.db.insert("members", { tokenIdentifier: `iss|${who}`, tenant });
    });
  return { t, fake, settle, advance, as, ann, bob, info, send, annFile, join };
}

describe("README and topic-page samples", () => {
  test("an authenticated caller uploads, completes and gets a link; the hook records the file", async () => {
    const { t, ann, info, annFile } = setup();
    const id = await annFile();
    expect(await info(id)).toMatchObject({
      status: "ready",
      owner: "ann",
      store: "uploads",
      size: 5,
    });
    expect(
      await ann.query(api.readmeExamples.fileUrl, { id, at: NOW }),
    ).toMatch(/^fake:\/\/get\//);
    expect(
      await ann.query(api.readmeExamples.fileDownload, {
        id,
        at: NOW,
        filename: "hello.txt",
      }),
    ).toMatch(/^fake:\/\/get\//);
    const rows = await t.run((ctx) => ctx.db.query("files").collect());
    expect(rows).toMatchObject([
      { owner: "ann", object: id, store: "uploads", size: 5 },
    ]);
    const mine = await ann.query(api.readmeExamples.myObjects, {
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(mine.page.map((o: ObjectInfo) => o.id)).toEqual([id]);
  });

  test("an unauthenticated caller is refused", async () => {
    const { t, info, annFile } = setup();
    const id = await annFile();
    const refused = /not signed in/;
    const calls = [
      () =>
        t.mutation(api.readmeExamples.startUpload, {
          contentType: "text/plain",
          size: 5,
        }),
      () => t.mutation(api.readmeExamples.finishUpload, { id }),
      () => t.query(api.readmeExamples.fileUrl, { id, at: NOW }),
      () =>
        t.query(api.readmeExamples.myObjects, {
          paginationOpts: { numItems: 10, cursor: null },
        }),
      () =>
        t.action(api.readmeExamples.startLargeUpload, {
          contentType: "video/mp4",
          size: 5,
        }),
      () =>
        t.mutation(api.readmeExamples.startMediaUpload, {
          contentType: "image/png",
          size: 5,
        }),
      () => t.action(api.readmeExamples.saveSettings, { json: "{}" }),
      () =>
        t.action(api.readmeExamples.importFromUrl, {
          url: "https://images.example.com/a.png",
          contentType: "image/png",
        }),
      () =>
        t.mutation(api.readmeExamples.startTeamUpload, {
          name: "a.txt",
          contentType: "text/plain",
          size: 1,
        }),
      () =>
        t.query(api.readmeExamples.dayLinks, { days: ["2026-12-09"], at: NOW }),
      () => t.query(api.readmeExamples.teamUsage, {}),
      () => t.query(api.readmeExamples.jobProgress, { jobId: "j" }),
      () => t.mutation(api.readmeExamples.deleteFile, { id }),
      () => t.mutation(api.readmeExamples.archiveCopy, { id }),
      () => t.mutation(api.readmeExamples.deleteProject, { project: "p" }),
    ];
    for (const call of calls) await expect(call()).rejects.toThrow(refused);
    expect(await info(id)).toMatchObject({ status: "ready" });
  });

  test("another user can't read, finish, replace, copy or delete the file", async () => {
    const { bob, info, annFile } = setup();
    const id = await annFile();
    expect(
      await bob.query(api.readmeExamples.fileUrl, { id, at: NOW }),
    ).toBeNull();
    const calls = [
      () => bob.mutation(api.readmeExamples.finishUpload, { id }),
      () => bob.mutation(api.readmeExamples.deleteFile, { id }),
      () => bob.mutation(api.readmeExamples.archiveCopy, { id }),
      () => bob.mutation(api.readmeExamples.archiveMove, { id }),
      () =>
        bob.mutation(api.readmeExamples.startReplace, {
          id,
          contentType: "text/plain",
          size: 1,
        }),
    ];
    for (const call of calls)
      await expect(call()).rejects.toThrow(/no such file/);
    expect(await info(id)).toMatchObject({ status: "ready", store: "uploads" });
  });

  test("a replace keeps the id, and the hook records the new size", async () => {
    const { t, ann, info, send, settle, annFile } = setup();
    const id = await annFile();
    const { id: same, target } = await ann.mutation(
      api.readmeExamples.startReplace,
      { id, contentType: "text/plain", size: 11 },
    );
    expect(same).toBe(id);
    expect(await info(id)).toMatchObject({ status: "ready", size: 5 });
    await send(target, "hello again", "text/plain");
    await ann.mutation(api.readmeExamples.finishUpload, { id });
    await settle();
    expect(await info(id)).toMatchObject({ status: "ready", size: 11 });
    const rows = await t.run((ctx) => ctx.db.query("files").collect());
    expect(rows).toMatchObject([{ object: id, size: 11 }]);
  });

  test("a named upload takes its key once; a large one from the action goes multipart", async () => {
    const { ann, info } = setup();
    const { id } = await ann.mutation(api.readmeExamples.startNamedUpload, {
      name: "notes.txt",
      contentType: "text/plain",
      size: 3,
    });
    expect(await info(id)).toMatchObject({ key: "users/ann/notes.txt" });
    await expect(
      ann.mutation(api.readmeExamples.startNamedUpload, {
        name: "notes.txt",
        contentType: "text/plain",
        size: 3,
      }),
    ).rejects.toThrow(/KEY_TAKEN|taken|registered/);
    const { target } = await ann.action(api.readmeExamples.startLargeUpload, {
      contentType: "video/mp4",
      size: 300 * 1024 ** 2,
    });
    expect(target.kind).toBe("multipart");
  });

  test("a Convex-storage upload completes with its storage id", async () => {
    const { t, ann, info, settle } = setup();
    const { id, target } = await ann.mutation(
      api.readmeExamples.startMediaUpload,
      { contentType: "image/png", size: 4 },
    );
    expect(target.kind).toBe("convex");
    const storageId = await (t as unknown as InComponent).runInComponent(
      "docs",
      (ctx) => ctx.storage.store(new Blob(["png!"], { type: "image/png" })),
    );
    await ann.mutation(api.readmeExamples.finishUpload, { id, storageId });
    await settle();
    expect(await info(id)).toMatchObject({
      status: "ready",
      store: "media",
      key: storageId,
    });
    await expect(
      ann.mutation(api.readmeExamples.startMediaUpload, {
        contentType: "text/plain",
        size: 4,
      }),
    ).rejects.toThrow(/does not accept/);
  });

  test("uploadPhoto stores the bytes and registers them as the caller's; a refused file is deleted by the action", async () => {
    const { t, ann, info } = setup();
    const png = new TextEncoder().encode("png!").buffer;
    const id = await ann.action(api.readmeExamples.uploadPhoto, {
      bytes: png,
      contentType: "image/png",
    });
    const object = await info(id);
    expect(object).toMatchObject({
      status: "ready",
      store: "photos",
      owner: "ann",
      origin: "adopted",
      size: 4,
      contentType: "image/png",
    });
    const storageId = object?.key as string;
    const rows = await t.run((ctx) => ctx.db.query("userFiles").collect());
    expect(rows).toMatchObject([{ owner: "ann", storageId }]);
    // The link is the app's own serving URL for the file.
    const own = await t.run((ctx) =>
      ctx.storage.getUrl(storageId as Id<"_storage">),
    );
    expect(await t.run((ctx) => objects.downloadUrl(ctx, id))).toBe(own);
    // Not an image: refused before anything is registered, and the action
    // deletes the file it stored.
    await expect(
      ann.action(api.readmeExamples.uploadPhoto, {
        bytes: png,
        contentType: "text/plain",
      }),
    ).rejects.toThrow(/does not accept/);
    // Over the store's 10 MB, under Convex's limit on an argument's size.
    await expect(
      ann.action(api.readmeExamples.uploadPhoto, {
        bytes: new Uint8Array(10_000_001).buffer,
        contentType: "image/png",
      }),
    ).rejects.toThrow(
      /10000001 bytes is over store "photos"'s limit of 10000000/,
    );
    const files = await t.run((ctx) =>
      ctx.db.system.query("_storage").collect(),
    );
    expect(files.map((f) => f._id)).toEqual([storageId]);
  });

  test("adoptPhotos registers the files a userFiles row names; forgetPhoto lets one go and leaves its file", async () => {
    const { t, settle, info } = setup();
    const store = (body: string) =>
      t.run((ctx) =>
        ctx.storage.store(new Blob([body], { type: "image/png" })),
      );
    const anns = await store("ann's");
    const bobs = await store("bob's");
    const nobodys = await store("nobody's");
    await t.run(async (ctx) => {
      await ctx.db.insert("userFiles", { owner: "ann", storageId: anns });
      await ctx.db.insert("userFiles", { owner: "bob", storageId: bobs });
    });
    const jobId = await t.mutation(internal.readmeExamples.adoptPhotos, {});
    await settle();
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 2, skipped: 1 },
    });
    const byKey = (key: string) =>
      t.run((ctx) => objects.getByKey(ctx, "photos", key));
    expect(await byKey(anns)).toMatchObject({
      owner: "ann",
      status: "ready",
      origin: "adopted",
      contentType: "image/png",
    });
    expect(await byKey(bobs)).toMatchObject({ owner: "bob" });
    expect(await byKey(nobodys)).toBeNull();

    const id = (await byKey(anns))?.id as string;
    await t.mutation(internal.readmeExamples.forgetPhoto, { id });
    expect(await info(id)).toMatchObject({
      status: "deleted",
      forgotten: true,
    });
    const files = await t.run((ctx) =>
      ctx.db.system.query("_storage").collect(),
    );
    expect(files.map((f) => f._id).sort()).toEqual(
      [anns, bobs, nobodys].sort(),
    );
  });

  test("copy makes a new object, move keeps the id; only the starter sees the job", async () => {
    const { t, ann, bob, info, settle, annFile } = setup();
    const id = await annFile("archive me");
    const copyJob = await ann.mutation(api.readmeExamples.archiveCopy, { id });
    await settle();
    expect(
      await ann.query(api.readmeExamples.jobProgress, { jobId: copyJob }),
    ).toMatchObject({ kind: "copy", status: "done" });
    expect(
      await bob.query(api.readmeExamples.jobProgress, { jobId: copyJob }),
    ).toBeNull();
    const copies = await t.run((ctx) => ctx.db.query("files").collect());
    expect(copies.map((r) => r.store).sort()).toEqual(["archive", "uploads"]);
    await ann.mutation(api.readmeExamples.archiveMove, { id });
    await settle();
    expect(await info(id)).toMatchObject({
      id,
      store: "archive",
      status: "ready",
    });
  });

  test("publishNotes copies to the exact key with the new type; the key is then taken", async () => {
    const { t, ann, bob, fake, settle, annFile } = setup();
    const id = await annFile("# notes");
    await expect(
      bob.mutation(api.readmeExamples.publishNotes, { id, slug: "x" }),
    ).rejects.toThrow(/no such file/);
    const jobId = await ann.mutation(api.readmeExamples.publishNotes, {
      id,
      slug: "hello",
    });
    await settle();
    expect(
      await ann.query(api.readmeExamples.jobProgress, { jobId }),
    ).toMatchObject({ kind: "copy", status: "done" });
    const copy = await t.run(async (ctx) =>
      objects.get(ctx, { store: "assets", key: "notes/hello.md" }),
    );
    expect(copy).toMatchObject({
      status: "ready",
      owner: "ann",
      contentType: "text/markdown",
      size: 7,
    });
    expect(fake.objects.get("notes/hello.md")?.contentType).toBe(
      "text/markdown",
    );
    // The source keeps its own type.
    expect(
      await t.run(async (ctx) => objects.get(ctx, id as ObjectId)),
    ).toMatchObject({ contentType: "text/plain", store: "uploads" });
    await expect(
      ann.mutation(api.readmeExamples.publishNotes, { id, slug: "hello" }),
    ).rejects.toThrow(/is already registered/);
  });

  test("moveAllToArchive moves every uploads object, ids unchanged", async () => {
    const { t, info, settle, annFile } = setup();
    const a = await annFile("one");
    const b = await annFile("two");
    await t.mutation(internal.readmeExamples.moveAllToArchive, {});
    await settle();
    expect(await info(a)).toMatchObject({ id: a, store: "archive" });
    expect(await info(b)).toMatchObject({ id: b, store: "archive" });
  });

  test("saveSettings writes once and replaces in place; server reads", async () => {
    const { t, ann, fake, info, settle } = setup();
    const first = await ann.action(api.readmeExamples.saveSettings, {
      json: '{"theme":"dark"}',
    });
    await settle();
    const second = await ann.action(api.readmeExamples.saveSettings, {
      json: '{"theme":"light"}',
    });
    await settle();
    expect(second).toBe(first);
    expect(await info(first)).toMatchObject({
      key: "users/ann/settings.json",
      status: "ready",
      size: 17,
    });
    expect(
      new TextDecoder().decode(
        fake.objects.get("users/ann/settings.json")?.body,
      ),
    ).toBe('{"theme":"light"}');
    expect(
      await t.action(internal.readmeExamples.providerView, { id: first }),
    ).toMatchObject({ size: 17 });
    const page = await t.action(internal.readmeExamples.bucketPage, {
      prefix: "users/ann/",
    });
    expect(page.items.map((i) => i.key)).toEqual(["users/ann/settings.json"]);
  });

  test("tenants: keys lead with the tenant, links stay in it, and a project prefix is deleted", async () => {
    const { t, fake, as, info, send, settle, join } = setup();
    await join("dee", "acme");
    await join("eve", "globex");
    const dee = as("dee");
    const eve = as("eve");
    const { id, target } = await dee.mutation(
      api.readmeExamples.startTeamUpload,
      { name: "days/2026-12-09.parquet", contentType: "text/plain", size: 3 },
    );
    expect(await info(id)).toMatchObject({
      key: "acme/days/2026-12-09.parquet",
      tenant: "acme",
      owner: "dee",
    });
    await send(target, "day", "text/plain");
    await t.run((ctx) => objects.completeUpload(ctx, { id: id as ObjectId }));
    await settle();
    const links = await dee.query(api.readmeExamples.dayLinks, {
      days: ["2026-12-09", "2026-12-10"],
      at: NOW,
    });
    expect(links[0]).toMatch(/^fake:\/\/get\//);
    expect(links[1]).toBeNull();
    expect(
      await eve.query(api.readmeExamples.dayLinks, {
        days: ["2026-12-09"],
        at: NOW,
      }),
    ).toEqual([null]);
    await expect(
      as("nobody").query(api.readmeExamples.dayLinks, { days: [], at: NOW }),
    ).rejects.toThrow(/not a member/);
    // Dee's usage counts the verified day file; Eve's tenant is apart.
    expect(await dee.query(api.readmeExamples.teamUsage, {})).toEqual({
      owner: { bytes: 3, count: 1, limits: { bytes: 10_000_000_000 } },
      tenant: {
        bytes: 3,
        count: 1,
        limits: { bytes: 1_000_000_000_000, count: 1_000_000 },
      },
    });
    expect(await eve.query(api.readmeExamples.teamUsage, {})).toMatchObject({
      owner: { bytes: 0, count: 0 },
      tenant: { bytes: 0, count: 0 },
    });

    const p = await dee.mutation(api.readmeExamples.startTeamUpload, {
      name: "projects/p1/a.txt",
      contentType: "text/plain",
      size: 1,
    });
    await send(p.target, "a", "text/plain");
    await t.run((ctx) => objects.completeUpload(ctx, { id: p.id as ObjectId }));
    await settle();
    await expect(
      dee.mutation(api.readmeExamples.deleteProject, { project: "../x" }),
    ).rejects.toThrow(/not a project name/);
    await dee.mutation(api.readmeExamples.deleteProject, { project: "p1" });
    await settle();
    expect(await info(p.id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has("acme/projects/p1/a.txt")).toBe(false);
    expect(await info(id)).toMatchObject({ status: "ready" });
  });

  test("a scratch upload expires a day after it is created", async () => {
    const { ann, info } = setup();
    const { id } = await ann.mutation(api.readmeExamples.startScratchUpload, {
      contentType: "text/plain",
      size: 1,
    });
    expect(await info(id)).toMatchObject({
      key: `tmp/${id}`,
      expiresAt: NOW + 24 * HOUR,
    });
  });

  test("adoption registers legacy keys with the owner the key names", async () => {
    const { t, fake, settle } = setup();
    await fake.put({}, "legacy/user-9/a.txt", "a", { contentLength: 1 });
    await fake.put({}, "legacy/b.txt", "b", { contentLength: 1 });
    const jobId = await t.mutation(internal.readmeExamples.adoptLegacy, {});
    await settle();
    const list = await t.run((ctx) =>
      objects.list(ctx, {
        owner: "user-9",
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(list.page).toMatchObject([
      { key: "legacy/user-9/a.txt", origin: "adopted" },
    ]);
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 1, skipped: 1 },
    });
  });

  test("reconcile reports a tenant's missing objects", async () => {
    const { t, fake, as, send, settle, join } = setup();
    await join("dee", "acme");
    const { id, target } = await as("dee").mutation(
      api.readmeExamples.startTeamUpload,
      { name: "gone.txt", contentType: "text/plain", size: 1 },
    );
    await send(target, "g", "text/plain");
    await t.run((ctx) => objects.completeUpload(ctx, { id: id as ObjectId }));
    await settle();
    fake.objects.delete("acme/gone.txt");
    const jobId = await t.mutation(internal.readmeExamples.reconcileTenant, {
      tenant: "acme",
    });
    await settle();
    const missing = await t.query(internal.readmeExamples.missingObjects, {
      jobId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(missing.page).toMatchObject([
      { key: "acme/gone.txt", status: "missing" },
    ]);
  });

  test("the bucket check reports each S3 store", async () => {
    const { t } = setup();
    const reports = await t.action(internal.readmeExamples.checkBuckets, {});
    expect(reports.map((r) => r.store)).toEqual([
      "uploads",
      "assets",
      "archive",
      "scratch",
    ]);
  });

  test("records credentials come from the STS cache, refreshed by the action", async () => {
    const { t } = setup();
    const args = {
      store: "records",
      tenant: null,
      purpose: "download" as const,
    };
    await expect(
      t.query(internal.readmeExamples.credentials, args),
    ).rejects.toThrow(/not cached/);
    vi.stubEnv("AWS_ACCESS_KEY_ID", "base-key");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "base-secret");
    vi.stubEnv("RECORDS_ROLE_ARN", "arn:aws:iam::123456789012:role/records");
    const expiration = new Date(NOW + HOUR).toISOString();
    const fetched: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        fetched.push(String(input instanceof Request ? input.url : input));
        return new Response(
          `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>ASIAEXAMPLE</AccessKeyId><SecretAccessKey>session-secret</SecretAccessKey><SessionToken>session-token</SessionToken><Expiration>${expiration}</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
        );
      }),
    );
    await t.action(internal.readmeExamples.refreshRecordsCredentials, {});
    expect(fetched).toEqual(["https://sts.amazonaws.com/"]);
    expect(await t.query(internal.readmeExamples.credentials, args)).toEqual({
      accessKeyId: "ASIAEXAMPLE",
      secretAccessKey: "session-secret",
      sessionToken: "session-token",
    });
    vi.setSystemTime(NOW + HOUR - 4 * 60_000);
    await expect(
      t.query(internal.readmeExamples.credentials, args),
    ).rejects.toThrow(/expiring/);
  });

  test("tenant credentials name the tenant's bucket; an unknown tenant is refused", async () => {
    const { t } = setup();
    expect(
      await t.query(internal.readmeExamples.credentials, {
        store: "team",
        tenant: "acme",
        purpose: "upload",
      }),
    ).toMatchObject({ bucket: "acme-files" });
    await expect(
      t.query(internal.readmeExamples.credentials, {
        store: "team",
        tenant: "initech",
        purpose: "upload",
      }),
    ).rejects.toThrow(/no bucket/);
  });

  test("imports only from the listed hosts", async () => {
    const { ann } = setup();
    for (const url of [
      "https://evil.example.net/a.png",
      "http://images.example.com/a.png",
    ]) {
      await expect(
        ann.action(api.readmeExamples.importFromUrl, {
          url,
          contentType: "image/png",
        }),
      ).rejects.toThrow(/only from the listed hosts/);
    }
  });

  test("a public asset's URL is null until it is registered", async () => {
    const { t } = setup();
    expect(
      await t.query(api.readmeExamples.assetUrl, { key: "logo.svg" }),
    ).toBeNull();
  });

  test("refreshUploadLink re-signs the caller's open upload, and nobody else's", async () => {
    const { ann, bob, send, settle, info } = setup();
    const { id } = await ann.mutation(api.readmeExamples.startUpload, {
      contentType: "text/plain",
      size: 5,
    });
    const target = await ann.mutation(api.readmeExamples.refreshUploadLink, {
      id,
    });
    await expect(
      bob.mutation(api.readmeExamples.refreshUploadLink, { id }),
    ).rejects.toThrow(/of this owner/);
    await send(target, "hello", "text/plain");
    await ann.mutation(api.readmeExamples.finishUpload, { id });
    await settle();
    expect(await info(id)).toMatchObject({ status: "ready", size: 5 });
  });

  test("saveDrafts replaces a draft saved before, keeping its id, and registers a new one", async () => {
    const { ann, send, settle, info } = setup();
    const first = await ann.mutation(api.readmeExamples.saveDrafts, {
      files: [{ name: "a.txt", contentType: "text/plain", size: 1 }],
    });
    await send(first.targets[0] as UploadTarget, "a", "text/plain");
    await ann.mutation(api.readmeExamples.finishUpload, {
      id: first.ids[0] as string,
    });
    await settle();
    const again = await ann.mutation(api.readmeExamples.saveDrafts, {
      files: [
        { name: "a.txt", contentType: "text/plain", size: 2 },
        { name: "b.txt", contentType: "text/plain", size: 1 },
      ],
    });
    expect(again.ids[0]).toBe(first.ids[0]);
    expect(await info(again.ids[1] as string)).toMatchObject({
      key: "drafts/ann/b.txt",
      status: "pending",
    });
    expect(await info(again.ids[0] as string)).toMatchObject({
      status: "replacing",
    });
  });

  test("keepFile sets, then clears, the caller's file's expiry", async () => {
    const { ann, bob, info, annFile } = setup();
    const id = await annFile();
    const at = Date.now();
    await ann.mutation(api.readmeExamples.keepFile, { id, days: 2 });
    const expiresAt = (await info(id))?.expiresAt as number;
    expect(expiresAt - (at + 48 * HOUR)).toBeGreaterThanOrEqual(0);
    expect(expiresAt - (at + 48 * HOUR)).toBeLessThan(1000);
    await expect(
      bob.mutation(api.readmeExamples.keepFile, { id, days: null }),
    ).rejects.toThrow(/no such file/);
    await ann.mutation(api.readmeExamples.keepFile, { id, days: null });
    expect((await info(id))?.expiresAt).toBeUndefined();
  });

  test("renameFile moves the caller's file to a key of their own, same id", async () => {
    const { ann, info, settle, annFile } = setup();
    const id = await annFile();
    await ann.mutation(api.readmeExamples.renameFile, {
      id,
      name: "renamed.txt",
    });
    await settle();
    expect(await info(id)).toMatchObject({
      key: "users/ann/renamed.txt",
      status: "ready",
    });
  });

  test("adoptShared gives each key the owner and tenant it names", async () => {
    const { t, fake, settle } = setup();
    await fake.put({}, "shared/acme/user-9/a.txt", "a", { contentLength: 1 });
    await fake.put({}, "shared/stray.txt", "b", { contentLength: 1 });
    const jobId = await t.mutation(internal.readmeExamples.adoptShared, {});
    await settle();
    expect(
      await t.run((ctx) =>
        objects.getByKey(ctx, "uploads", "shared/acme/user-9/a.txt", "acme"),
      ),
    ).toMatchObject({ owner: "user-9", tenant: "acme", origin: "adopted" });
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "done",
      progress: { objects: 1, skipped: 1 },
    });
  });

  test("projectFiles lists the tenant's files under one project, by key", async () => {
    const { t, as, send, settle, join } = setup();
    await join("dee", "acme");
    const dee = as("dee");
    for (const name of ["projects/p1/b.txt", "projects/p1/a.txt", "x.txt"]) {
      const { id, target } = await dee.mutation(
        api.readmeExamples.startTeamUpload,
        { name, contentType: "text/plain", size: 1 },
      );
      await send(target, "a", "text/plain");
      await t.run((ctx) => objects.completeUpload(ctx, { id: id as ObjectId }));
    }
    await settle();
    const page = await dee.query(api.readmeExamples.projectFiles, {
      project: "p1",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(page.page.map((o: ObjectInfo) => o.key)).toEqual([
      "acme/projects/p1/a.txt",
      "acme/projects/p1/b.txt",
    ]);
  });
});
