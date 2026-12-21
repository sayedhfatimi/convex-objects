/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../../test/app/script.js";
import { NOW, owners, type Row, setup } from "../../../test/harness.js";
import { appAdapter } from "../../providers/app.js";
import { resetAdapters } from "../../providers/registry.js";
import { ObjectsError } from "../../shared/types.js";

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

const app = { provider: "app" as const };

type Harness = ReturnType<typeof setup>;

/**
 * Runs `fn` in the app (the root component), even from inside a component
 * function: `t.run` runs in the caller's component.
 */
const inApp = <T>(h: Harness, fn: (ctx: never) => Promise<T>) =>
  (
    h.t as unknown as {
      runInComponent(path: string, fn: (ctx: never) => Promise<T>): Promise<T>;
    }
  ).runInComponent("", fn);

/** The app's own `_storage` rows. */
const appFiles = (h: Harness) =>
  h.t.run(
    async (ctx) =>
      (await ctx.db.system.query("_storage").collect()) as unknown as Row[],
  );

/** A file stored in the app's own storage, as the browser's POST to its upload URL would. */
const storeInApp = (h: Harness, body: string, type?: string) =>
  h.t.run((ctx) =>
    ctx.storage.store(
      new Blob([body], type === undefined ? {} : { type: type }),
    ),
  );

/** The app deletes one of its files itself. */
const deleteInApp = (h: Harness, id: string) =>
  h.t.run((ctx) => ctx.storage.delete(id));

/** A `ready` object in `store`, its file stored in the app's storage and completed by its id. */
async function readyIn(h: Harness, store: string, body: string) {
  const { id } = await h.t.run((ctx) =>
    h.objects.createUpload(ctx, {
      store,
      owner: "user_1",
      contentType: "text/plain",
      size: body.length,
    }),
  );
  const storageId = await storeInApp(h, body, "text/plain");
  await h.t.run((ctx) => h.objects.completeUpload(ctx, { id, storageId }));
  await h.settle();
  return { id, storageId };
}

/** Runs a component function directly, as its pool or scheduler would. */
function fun(h: Harness, udfPath: string, args: Record<string, unknown>) {
  return (
    h.t as unknown as {
      fun(
        p: { componentPath: string; udfPath: string },
        a: unknown,
      ): Promise<unknown>;
    }
  ).fun({ componentPath: "objects", udfPath }, args);
}

const adoptAll = async (h: Harness, store = "files") => {
  const jobId = await h.t.run((ctx) =>
    h.objects.adopt(ctx, { store, prefix: "", owner: "sys" }),
  );
  await h.settle();
  return jobId;
};

const jobOf = (h: Harness, jobId: string) =>
  h.t.run((ctx) => h.objects.job(ctx, jobId));

/** Every item of the job, read page by page. */
async function missingOf(h: Harness, jobId: string) {
  const items: { key: string; objectId?: string; status: string }[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page: Awaited<ReturnType<Harness["objects"]["jobItems"]>> =
      await h.t.run((ctx) =>
        h.objects.jobItems(ctx, jobId, {
          paginationOpts: { numItems: 1000, cursor },
        }),
      );
    for (const i of page.page) {
      items.push({ key: i.key, objectId: i.objectId, status: i.status });
    }
    if (page.isDone) return items;
    cursor = page.continueCursor;
  }
}

const adopted = async (h: Harness) =>
  (await h.rows("objects")).filter((r) => r.origin === "adopted");

describe("adopting an app store", () => {
  test("registers every unregistered file with the owner query's answers, keeping its type", async () => {
    const h = setup({ files: app });
    const a = await storeInApp(h, "aa", "image/png");
    const b = await storeInApp(h, "bbb", "text/plain");
    const c = await storeInApp(h, "c");
    const d = await storeInApp(h, "dddd", "text/plain");
    const answers = new Map<string, unknown>([
      [a, "user_a"],
      [b, { owner: "user_b", tenant: "t1" }],
      [c, "user_c"],
      [d, null],
    ]);
    script.owners = (keys) => keys.map((k) => answers.get(k) ?? null);
    const jobId = await h.t.run((ctx) =>
      h.objects.adopt(ctx, { store: "files", prefix: "", owner: owners }),
    );
    await h.settle();

    // One owner call, the files in creation order.
    expect(script.ownerCalls).toEqual([{ store: "files", keys: [a, b, c, d] }]);
    const files = new Map((await appFiles(h)).map((f) => [f._id as string, f]));
    const rows = new Map((await h.rows("objects")).map((r) => [r.key, r]));
    expect(rows.size).toBe(3);
    const expected = {
      [a]: { owner: "user_a", size: 2, contentType: "image/png" },
      [b]: {
        owner: "user_b",
        size: 3,
        contentType: "text/plain",
        tenant: "t1",
      },
      [c]: { owner: "user_c", size: 1 },
    };
    for (const [key, want] of Object.entries(expected)) {
      const file = files.get(key);
      expect(rows.get(key)).toMatchObject({
        store: "files",
        status: "ready",
        origin: "adopted",
        componentKey: true,
        etag: file?.sha256,
        readyAt: file?._creationTime,
        ...want,
      });
    }
    expect(rows.get(c)?.contentType).toBeUndefined();
    expect(rows.get(a)?.tenant).toBeUndefined();
    expect(await jobOf(h, jobId)).toMatchObject({
      kind: "adopt",
      status: "done",
      progress: { objects: 3, bytes: 6, failed: 0, skipped: 1 },
    });
    expect(await missingOf(h, jobId)).toEqual([]);
    // Nothing is deleted from the app's storage.
    expect(files.size).toBe(4);
    expect(await h.rows("jobs")).toEqual([
      expect.not.objectContaining({ after: expect.anything() }),
    ]);
  });

  test("a file registered in another app store is not adopted, nor counted by reconcile", async () => {
    const h = setup({ files: app, other: app });
    const { id: held } = await readyIn(h, "other", "hello");
    const free = await storeInApp(h, "free");
    const report = await h.t.run((ctx) =>
      h.objects.reconcile(ctx, { store: "files", prefix: "" }),
    );
    await h.settle();
    expect(await jobOf(h, report)).toMatchObject({
      status: "done",
      progress: { objects: 1, skipped: 0 },
    });
    const jobId = await adoptAll(h);
    expect((await adopted(h)).map((r) => [r.store, r.key])).toEqual([
      ["files", free],
    ]);
    expect(await h.row(held)).toMatchObject({
      store: "other",
      status: "ready",
    });
    expect(await jobOf(h, jobId)).toMatchObject({
      status: "done",
      progress: { objects: 1, skipped: 0 },
    });
  });

  test("a file another app store deleted after the listing is not adopted", async () => {
    const h = setup({ files: app, other: app });
    const { id, storageId } = await readyIn(h, "other", "hello");
    const real = appAdapter.list;
    vi.spyOn(appAdapter, "list").mockImplementationOnce(
      async (actx, prefix, o) => {
        const page = await real(actx, prefix, o);
        // The listing still shows the file; then the other store's delete
        // runs and its row is a tombstone.
        await vi.advanceTimersByTimeAsync(1000);
        await inApp(h, (ctx) => h.objects.delete(ctx, id));
        await fun(h, "deletes:clean", { id });
        return page;
      },
    );
    const jobId = await adoptAll(h);
    expect(await h.row(id)).toMatchObject({ status: "deleted" });
    expect((await appFiles(h)).map((f) => f._id)).not.toContain(storageId);
    expect(await adopted(h)).toEqual([]);
    expect(await jobOf(h, jobId)).toMatchObject({
      status: "done",
      progress: { objects: 0, skipped: 1 },
    });
  });

  test("files newer than an open keyless upload are skipped, and adopted on a later run once it completes", async () => {
    const h = setup({ files: app });
    const before = await storeInApp(h, "old");
    vi.advanceTimersByTime(1000);
    const { id } = await h.t.run((ctx) =>
      h.objects.createUpload(ctx, {
        store: "files",
        owner: "user_1",
        contentType: "text/plain",
        size: 5,
      }),
    );
    vi.advanceTimersByTime(1000);
    // The upload's own file, posted but not yet reported, and another one.
    const own = await storeInApp(h, "hello", "text/plain");
    const later = await storeInApp(h, "later");
    const first = await adoptAll(h);
    expect((await adopted(h)).map((r) => r.key)).toEqual([before]);
    expect(await jobOf(h, first)).toMatchObject({
      status: "done",
      progress: { objects: 1, skipped: 2 },
    });

    await h.t.run((ctx) =>
      h.objects.completeUpload(ctx, { id, storageId: own }),
    );
    await h.settle();
    expect(await h.row(id)).toMatchObject({ status: "ready", key: own });
    const again = await adoptAll(h);
    expect((await adopted(h)).map((r) => r.key)).toEqual([before, later]);
    expect(await jobOf(h, again)).toMatchObject({
      status: "done",
      progress: { objects: 1, skipped: 0 },
    });
  });

  test("files newer than an open keyless replacement are skipped, and adopted once it completes", async () => {
    const h = setup({ files: app });
    const { id } = await readyIn(h, "files", "first");
    vi.advanceTimersByTime(1000);
    await h.t.run((ctx) =>
      h.objects.replace(ctx, id, { contentType: "text/plain", size: 6 }),
    );
    vi.advanceTimersByTime(1000);
    const next = await storeInApp(h, "second", "text/plain");
    const later = await storeInApp(h, "later");
    const first = await adoptAll(h);
    expect(await adopted(h)).toEqual([]);
    expect(await jobOf(h, first)).toMatchObject({
      progress: { objects: 0, skipped: 2 },
    });

    await h.t.run((ctx) =>
      h.objects.completeUpload(ctx, { id, storageId: next }),
    );
    await h.settle();
    expect(await h.row(id)).toMatchObject({ status: "ready", key: next });
    const again = await adoptAll(h);
    expect((await adopted(h)).map((r) => r.key)).toEqual([later]);
    expect(await jobOf(h, again)).toMatchObject({
      progress: { objects: 1, skipped: 0 },
    });
  });

  test("a non-empty prefix is KEY_INVALID at the call: no job, no listing", async () => {
    const h = setup({ files: app });
    const key = await storeInApp(h, "hello", "text/plain");
    const list = vi.spyOn(appAdapter, "list");
    const refused = { data: { code: "KEY_INVALID" } };
    await expect(
      h.t.run((ctx) =>
        h.objects.adopt(ctx, { store: "files", prefix: "k", owner: "sys" }),
      ),
    ).rejects.toMatchObject(refused);
    await expect(
      h.t.run((ctx) =>
        h.objects.reconcile(ctx, { store: "files", prefix: "k" }),
      ),
    ).rejects.toMatchObject(refused);
    expect(await h.rows("jobs")).toEqual([]);
    await expect(
      h.t.action((ctx) =>
        h.objects.listProvider(ctx, { store: "files", prefix: "k" }),
      ),
    ).rejects.toMatchObject(refused);
    expect(list).not.toHaveBeenCalled();
    // The empty prefix lists the files, with their types.
    const listed = await h.t.action((ctx) =>
      h.objects.listProvider(ctx, { store: "files", prefix: "" }),
    );
    expect(listed.items).toEqual([
      expect.objectContaining({ key, size: 5, contentType: "text/plain" }),
    ]);
  });
});

describe("reconciling an app store", () => {
  test("counts files no app store holds and reports a registered row whose file the app deleted", async () => {
    const h = setup({ files: app, other: app });
    const gone = await readyIn(h, "files", "gone");
    await readyIn(h, "files", "kept");
    await readyIn(h, "other", "elsewhere");
    await storeInApp(h, "loose");
    await deleteInApp(h, gone.storageId);
    vi.advanceTimersByTime(1000);
    const jobId = await h.t.run((ctx) =>
      h.objects.reconcile(ctx, { store: "files", prefix: "" }),
    );
    // Registered after the job began, its file deleted at once: not reported.
    vi.advanceTimersByTime(1000);
    const late = await storeInApp(h, "late");
    await h.t.run((ctx) =>
      h.objects.register(ctx, { store: "files", key: late, owner: "user_1" }),
    );
    await deleteInApp(h, late);
    await h.settle();

    expect(await missingOf(h, jobId)).toEqual([
      { key: gone.storageId, objectId: gone.id, status: "missing" },
    ]);
    expect(await jobOf(h, jobId)).toMatchObject({
      kind: "reconcile",
      status: "done",
      progress: { objects: 1, skipped: 0 },
    });
    // Reconciling inserts nothing: the one adopted row is the late register.
    expect((await adopted(h)).map((r) => r.key)).toEqual([late]);
  });

  test("a row a verified replace moves during the missing pass is not reported", async () => {
    const h = setup({ files: app });
    const { id } = await readyIn(h, "files", "first");
    const real = appAdapter.headMany?.bind(appAdapter);
    if (real === undefined) throw new Error("the app adapter has headMany");
    let next = "";
    const headMany = vi
      .spyOn(appAdapter, "headMany")
      .mockImplementationOnce(async (actx, keys) => {
        // Between the register's read and the provider's answer, the row is
        // replaced and verified, and its old file is gone.
        await inApp(h, (ctx) =>
          h.objects.replace(ctx, id, { contentType: "text/plain", size: 6 }),
        );
        next = await inApp(
          h,
          (ctx: { storage: { store(b: Blob): Promise<string> } }) =>
            ctx.storage.store(new Blob(["second"], { type: "text/plain" })),
        );
        await inApp(h, (ctx) =>
          h.objects.completeUpload(ctx, { id, storageId: next }),
        );
        await fun(h, "verify:run", { id });
        await fun(h, "deletes:clean", { id });
        return real(actx, keys);
      });
    const jobId = await h.t.run((ctx) =>
      h.objects.reconcile(ctx, { store: "files", prefix: "" }),
    );
    await h.settle();
    expect(headMany).toHaveBeenCalled();
    expect(await h.row(id)).toMatchObject({ status: "ready", key: next });
    expect((await appFiles(h)).map((f) => f._id)).toEqual([next]);
    expect(await missingOf(h, jobId)).toEqual([]);
    expect(await jobOf(h, jobId)).toMatchObject({ status: "done" });
  });

  test("a missing pass over more than one step's batches reports each gone file once, a retried step included", async () => {
    const h = setup({ files: app });
    // 5 registered files the app still has, and 1 996 registered rows whose
    // file is gone (as the app's functions answer for an id that is none of
    // its files), inserted straight into the register.
    const kept: string[] = [];
    for (let i = 0; i < 5; i++) {
      const key = await storeInApp(h, `kept ${i}`);
      kept.push(key);
      await h.t.run((ctx) =>
        h.objects.register(ctx, { store: "files", key, owner: "user_1" }),
      );
    }
    await h.inComponent(async ({ db }) => {
      const [first] = await db.query("objects").collect();
      const { _id, _creationTime, ...row } = first as Row;
      const insert = (
        db as unknown as { insert(t: string, d: unknown): Promise<string> }
      ).insert;
      for (let i = 0; i < 1996; i++) {
        await insert("objects", {
          ...row,
          key: `gone/${String(i).padStart(4, "0")}`,
        });
      }
    });
    const rows = await h.rows("objects");
    expect(rows).toHaveLength(2001);
    const want = rows
      .filter((r) => !kept.includes(r.key as string))
      .map((r) => ({ key: r.key, objectId: r._id, status: "missing" }))
      .sort((x, y) => ((x.key as string) < (y.key as string) ? -1 : 1));
    expect(want).toHaveLength(1996);
    vi.advanceTimersByTime(1000);
    const sorted = async (jobId: string) =>
      (await missingOf(h, jobId)).sort((x, y) => (x.key < y.key ? -1 : 1));

    const original = appAdapter.headMany;
    if (original === undefined) throw new Error("the app adapter has headMany");
    const headMany = vi
      .spyOn(appAdapter, "headMany")
      .mockImplementation((actx, keys) => original(actx, keys));
    const first = await h.t.run((ctx) =>
      h.objects.reconcile(ctx, { store: "files", prefix: "" }),
    );
    await h.settle();
    // 8 batches of 250 in the first step, the last row in a second one.
    expect(headMany.mock.calls.map(([, keys]) => keys.length)).toEqual([
      250, 250, 250, 250, 250, 250, 250, 250, 1,
    ]);
    const steps = headMany.mock.calls.map(([actx]) => actx);
    expect(new Set(steps.slice(0, 8)).size).toBe(1);
    expect(steps[8]).not.toBe(steps[0]);
    expect(await sorted(first)).toEqual(want);
    expect(await jobOf(h, first)).toMatchObject({
      status: "done",
      progress: { objects: 0, skipped: 0 },
    });

    // A step that fails after recording two batches is retried from where
    // it got to: nothing is reported twice.
    let calls = 0;
    headMany.mockImplementation(async (actx, keys) => {
      calls++;
      if (calls === 3) throw new ObjectsError("PROVIDER", "SlowDown");
      return await original(actx, keys);
    });
    const second = await h.t.run((ctx) =>
      h.objects.reconcile(ctx, { store: "files", prefix: "" }),
    );
    await h.settle();
    expect(calls).toBe(10);
    expect(await sorted(second)).toEqual(want);
    expect(await jobOf(h, second)).toMatchObject({ status: "done" });
  }, 60_000);
});

describe("an adoption step run twice", () => {
  test("registers and reports nothing twice, in either phase", async () => {
    const h = setup({ files: app });
    const key = await storeInApp(h, "aaa");
    const [file] = await appFiles(h);
    const gone = await readyIn(h, "files", "gone");
    await deleteInApp(h, gone.storageId);
    const jobId = await h.t.run((ctx) =>
      h.objects.adopt(ctx, { store: "files", prefix: "", owner: "sys" }),
    );
    const listedAt = Date.now();
    const item = {
      key,
      size: 3,
      etag: file?.sha256,
      lastModified: file?._creationTime,
    };
    const register = () =>
      fun(h, "jobs/adopt:register", { jobId, items: [item], listedAt });
    // The list phase: the page's registering mutation, then its pageDone.
    // A missing pass's finish is refused there.
    await fun(h, "jobs/adopt:missingDone", { jobId });
    expect(await jobOf(h, jobId)).toMatchObject({ status: "running" });
    expect(await register()).toBe(0);
    expect(await register()).toBe(0);
    expect(await adopted(h)).toHaveLength(1);
    const pageDone = () =>
      fun(h, "jobs/adopt:pageDone", { jobId, skipped: 0, found: 0 });
    await pageDone();
    await pageDone();
    const job = (await h.rows("jobs"))[0];
    expect(job).toMatchObject({
      status: "running",
      phase: "missing",
      progress: { objects: 1, skipped: 0 },
    });
    expect(job?.cursor).toBeUndefined();
    expect(job?.after).toBeUndefined();
    // A first list page retried now is not taken for the missing phase's.
    expect(await register()).toBeNull();
    expect(
      await fun(h, "jobs/adopt:recordMissing", { jobId, to: "~", rows: [] }),
    ).toBe(false);

    // The missing phase: one batch recorded, then the guarded finish.
    const rows = [{ id: gone.id, key: gone.storageId }];
    const record = () =>
      fun(h, "jobs/adopt:recordMissing", {
        jobId,
        phase: "missing",
        to: gone.storageId,
        rows,
      });
    expect(await record()).toBe(true);
    expect(await record()).toBe(false);
    const missingDone = () =>
      fun(h, "jobs/adopt:missingDone", { jobId, from: gone.storageId });
    await missingDone();
    await missingDone();
    expect(await jobOf(h, jobId)).toMatchObject({
      status: "done",
      progress: { objects: 1, skipped: 0 },
    });
    // The steps still queued find the job done.
    await h.settle();
    expect(await missingOf(h, jobId)).toEqual([
      { key: gone.storageId, objectId: gone.id, status: "missing" },
    ]);
    expect(await adopted(h)).toHaveLength(1);
    expect(await jobOf(h, jobId)).toMatchObject({
      status: "done",
      progress: { objects: 1, skipped: 0 },
    });
  });

  test("a list step that fails after registering a batch is retried without registering it twice", async () => {
    const h = setup({
      files: { ...app, quota: { perOwner: { bytes: "1 GB" } } },
    });
    await h.t.run(async (ctx) => {
      for (let i = 0; i < 300; i++) {
        await ctx.storage.store(new Blob([String(i)]));
      }
    });
    let calls = 0;
    script.owners = (keys) => {
      calls++;
      if (calls === 2) throw new Error("the owner query failed once");
      return keys.map(() => "sys");
    };
    const jobId = await h.t.run((ctx) =>
      h.objects.adopt(ctx, { store: "files", prefix: "", owner: owners }),
    );
    await h.settle();
    const rows = await adopted(h);
    expect(rows).toHaveLength(300);
    expect(new Set(rows.map((r) => r.key)).size).toBe(300);
    expect(await jobOf(h, jobId)).toMatchObject({
      status: "done",
      progress: { objects: 300, skipped: 0 },
    });
    const usage = await h.rows("usage");
    expect(usage.reduce((n, u) => n + (u.count as number), 0)).toBe(300);
  });
});
