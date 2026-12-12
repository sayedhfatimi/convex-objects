/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript, script } from "../../test/app/script.js";
import { HOUR, minio, NOW, type Row, setup } from "../../test/harness.js";
import { resetAdapters } from "../providers/registry.js";
import { ObjectsError } from "../shared/types.js";
import { internal } from "./_generated/api.js";

/** A component mutation's `ctx.runMutation`, for calling internal functions in a test. */
type Runner = {
  runMutation(ref: unknown, args: Record<string, unknown>): Promise<unknown>;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  resetAdapters();
});

const realSetTimeout = globalThis.setTimeout;

describe("updateMetadata", () => {
  test("replaces the metadata in the register only", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id } = await ready({ metadata: { a: 1 } });
    const copy = vi.spyOn(fake, "copy");
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { metadata: { b: "two" } }),
    );
    await settle();
    expect(await row(id)).toMatchObject({ metadata: { b: "two" } });
    expect(copy).not.toHaveBeenCalled();
  });

  test("a new content type is written by a self-copy, then recorded", async () => {
    const { t, fake, objects, row, settle, ready } = setup({
      files: { ...minio, cacheControl: "private, max-age=60" },
    });
    const { id, key } = await ready({ contentType: "image/png" });
    const copy = vi.spyOn(fake, "copy");
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    // Until the copy succeeds, the row keeps the type the provider serves.
    expect(await row(id)).toMatchObject({ contentType: "image/png" });
    await settle();
    expect(copy).toHaveBeenCalledWith(expect.anything(), key, key, {
      contentType: "image/webp",
      cacheControl: "private, max-age=60",
    });
    expect(fake.objects.get(key)?.contentType).toBe("image/webp");
    expect(await row(id)).toMatchObject({
      status: "ready",
      contentType: "image/webp",
      etag: fake.objects.get(key)?.etag,
    });
  });

  test("a self-copy that finds the row's version changed meanwhile records nothing", async () => {
    const { t, fake, objects, row, settle, ready, inComponent } = setup({
      files: minio,
    });
    const { id, key } = await ready({ contentType: "image/png" });
    const copy = fake.copy.bind(fake);
    // While the copy runs, the row moves on to another version of the key
    // (a replace verified in between).
    vi.spyOn(fake, "copy").mockImplementationOnce(async (...args) => {
      const result = await copy(...args);
      await inComponent((ctx) => ctx.db.patch(id, { etag: '"another"' }));
      return result;
    });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    await settle();
    expect(fake.objects.get(key)?.contentType).toBe("image/webp");
    expect(await row(id)).toMatchObject({
      status: "ready",
      contentType: "image/png",
      etag: '"another"',
    });
  });

  test("a self-copy that runs out of retries records why and keeps the type", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id } = await ready({ contentType: "image/png" });
    fake.fail(
      "copy",
      5,
      new ObjectsError("PROVIDER", "InternalError", undefined, { status: 500 }),
    );
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready", contentType: "image/png" });
    expect(r?.failure).toMatch(/content type change failed: InternalError/);
  });

  test("a type change is refused on immutable stores, Convex storage and types the store refuses", async () => {
    const { t, objects, ready } = setup({
      locked: { ...minio, immutable: true },
      pics: { ...minio, keyPrefix: "p/", accept: ["image/*"] },
      media: { provider: "convex" },
    });
    const locked = await ready({ store: "locked" });
    const pics = await ready({ store: "pics" });
    const retype = (id: string, contentType: string) =>
      t.run((ctx) => objects.updateMetadata(ctx, id as never, { contentType }));
    await expect(retype(locked.id, "image/webp")).rejects.toMatchObject({
      data: { code: "IMMUTABLE" },
    });
    await expect(retype(pics.id, "text/html")).rejects.toMatchObject({
      data: { code: "TYPE_REFUSED" },
    });

    const { id } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "media",
        owner: "o",
        contentType: "image/png",
        size: 1,
      }),
    );
    await expect(retype(id, "image/webp")).rejects.toMatchObject({
      data: { code: "NOT_READY" },
    });
  });

  test("Convex storage can't change a type (CAPABILITY serverSideCopy)", async () => {
    const { t, objects, settle, inComponent } = setup({
      media: { provider: "convex" },
    });
    const { id } = await t.run((ctx) =>
      objects.createUpload(ctx, {
        store: "media",
        owner: "o",
        contentType: "image/png",
        size: 4,
      }),
    );
    const storageId = await inComponent<string>((ctx) =>
      ctx.storage.store(new Blob(["png!"], { type: "image/png" })),
    );
    await t.run((ctx) => objects.completeUpload(ctx, { id, storageId }));
    await settle();
    await expect(
      t.run((ctx) =>
        objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
      ),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "serverSideCopy" },
    });
  });
});

describe("a type change in progress", () => {
  const inProgress = { data: { code: "NOT_READY" } };
  const message = /content type change is in progress/;

  test("a second type change while one is queued is refused, and the first one wins", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id, key } = await ready({ contentType: "image/png" });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    const second = t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/gif" }),
    );
    await expect(second).rejects.toMatchObject(inProgress);
    await expect(second).rejects.toThrow(message);
    // Going back to the type the row shows now is a second change too.
    await expect(
      t.run((ctx) =>
        objects.updateMetadata(ctx, id, { contentType: "image/png" }),
      ),
    ).rejects.toMatchObject(inProgress);
    await settle();
    expect(fake.objects.get(key)?.contentType).toBe("image/webp");
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready", contentType: "image/webp" });
    expect(r?.retyping).toBeUndefined();
    expect(r?.failure).toBeUndefined();
  });

  test("metadata, and the type already on its way, can still be set while it is queued", async () => {
    const { t, objects, row, settle, ready } = setup({ files: minio });
    const { id } = await ready({ contentType: "image/png" });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, {
        metadata: { b: 2 },
        contentType: "image/webp",
      }),
    );
    expect(await row(id)).toMatchObject({
      metadata: { b: 2 },
      contentType: "image/png",
    });
    await settle();
    expect(await row(id)).toMatchObject({
      metadata: { b: 2 },
      contentType: "image/webp",
    });
  });

  test("once the change succeeds or fails, another one may start", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id, key } = await ready({ contentType: "image/png" });
    const retype = (contentType: string) =>
      t.run((ctx) => objects.updateMetadata(ctx, id, { contentType }));
    await retype("image/webp");
    await settle();
    await retype("image/gif");
    await settle();
    expect(await row(id)).toMatchObject({ contentType: "image/gif" });

    fake.fail(
      "copy",
      5,
      new ObjectsError("PROVIDER", "InternalError", undefined, { status: 500 }),
    );
    await retype("image/avif");
    await settle();
    expect((await row(id))?.failure).toMatch(/content type change failed/);
    await retype("image/jpeg");
    await settle();
    expect(fake.objects.get(key)?.contentType).toBe("image/jpeg");
    const r = await row(id);
    expect(r).toMatchObject({ contentType: "image/jpeg" });
    expect(r?.retyping).toBeUndefined();
  });

  test("a replace or a put to the key waits for the change to finish", async () => {
    const { t, objects, row, settle, ready } = setup({ files: minio });
    const { id, key } = await ready({
      contentType: "application/json",
      key: "ctl/state.json",
    });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "text/plain" }),
    );
    const replace = t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "text/plain", size: 3 }),
    );
    await expect(replace).rejects.toMatchObject(inProgress);
    await expect(replace).rejects.toThrow(message);
    await expect(
      t.action((ctx) =>
        objects.put(ctx, {
          store: "files",
          owner: "user_1",
          key,
          body: "{}",
          contentType: "application/json",
        }),
      ),
    ).rejects.toThrow(message);
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ contentType: "text/plain" });
    expect(r?.replacing).toBeUndefined();
    await t.run((ctx) =>
      objects.replace(ctx, id, { contentType: "text/plain", size: 3 }),
    );
    expect((await row(id))?.replacing).toBeDefined();
  });

  test("a copy that begins while the change is queued fails its item", async () => {
    const { t, fake, objects, rows, settle, ready } = setup({
      files: minio,
      backup: { ...minio, bucket: "bkt2", keyPrefix: "b/" },
    });
    const { id } = await ready({ contentType: "image/png" });
    // The change waits on a retry while the copy begins.
    fake.fail(
      "copy",
      1,
      new ObjectsError("PROVIDER", "InternalError", undefined, { status: 500 }),
    );
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    const jobId = await t.run((ctx) =>
      objects.copy(ctx, { from: id, to: { store: "backup" } }),
    );
    await settle();
    expect(await t.run((ctx) => objects.job(ctx, jobId))).toMatchObject({
      status: "failed",
    });
    expect(await rows("jobItems")).toMatchObject([
      { status: "failed", error: expect.stringMatching(message) },
    ]);
  });

  /**
   * A self-copy the provider is still running: it read the object before
   * `go()` and writes it back (with the new type) after, as S3's copy may
   * land after a delete that came in between. `reached` resolves once the
   * copy has read the object.
   */
  const slowCopy = (fake: ReturnType<typeof setup>["fake"]) => {
    const copy = fake.copy.bind(fake);
    let go = () => {};
    const gate = new Promise<void>((r) => {
      go = r;
    });
    let reached = () => {};
    const atCopy = new Promise<void>((r) => {
      reached = r;
    });
    vi.spyOn(fake, "copy").mockImplementationOnce(async (actx, from, to, o) => {
      const read = fake.objects.get(from);
      reached();
      await gate;
      if (read !== undefined && !fake.objects.has(from)) {
        fake.objects.set(from, read);
      }
      return copy(actx, from, to, o);
    });
    return { atCopy, go };
  };

  /**
   * Runs the fake clock (and a real event-loop turn per step) until the
   * provider deleted something or `ms` of fake time has passed: whether a
   * delete runs while the self-copy is still in flight.
   */
  const driveUntilDeleted = async (
    fake: ReturnType<typeof setup>["fake"],
    ms = 10_000,
  ) => {
    const one = vi.spyOn(fake, "delete");
    const many = vi.spyOn(fake, "deleteMany");
    for (let i = 0; i < ms / 100; i++) {
      if (one.mock.calls.length + many.mock.calls.length > 0) return;
      await vi.advanceTimersByTimeAsync(100);
      await new Promise((r) => realSetTimeout(r, 0));
    }
  };

  /** Runs the fake clock until the slow copy has read the object. */
  const driveUntil = async (reached: Promise<void>) => {
    let done = false;
    void reached.then(() => {
      done = true;
    });
    for (let i = 0; i < 1000 && !done; i++) {
      await vi.advanceTimersByTimeAsync(10);
      await new Promise((r) => realSetTimeout(r, 0));
    }
    expect(done).toBe(true);
  };

  test.each(["delete", "expiry", "deletePrefix"] as const)(
    "%s during the self-copy: the provider delete waits for the change, so the key is not recreated",
    async (how) => {
      const { t, fake, objects, row, settle, ready } = setup({ files: minio });
      const { id, key } = await ready({
        contentType: "image/png",
        key: "p/a.png",
      });
      const { atCopy, go } = slowCopy(fake);
      await t.run((ctx) =>
        objects.updateMetadata(ctx, id, {
          contentType: "image/webp",
          ...(how === "expiry" ? { expiresAt: Date.now() + 5_000 } : {}),
        }),
      );
      await driveUntil(atCopy);
      if (how === "delete") await t.run((ctx) => objects.delete(ctx, id));
      if (how === "deletePrefix") {
        await t.run((ctx) =>
          objects.deletePrefix(ctx, { store: "files", prefix: "p/" }),
        );
      }
      await driveUntilDeleted(fake);
      // Accepted, and the object is on its way out while the copy runs.
      expect(await row(id)).toMatchObject({ status: "deleting" });
      expect(fake.objects.has(key)).toBe(true);
      go();
      await settle();
      const r = await row(id);
      expect(r).toMatchObject({ status: "deleted" });
      expect(r?.retyping).toBeUndefined();
      expect(r?.failure).toBeUndefined();
      expect(fake.objects.has(key)).toBe(false);
      expect(script.deleted).toMatchObject([{ id, key }]);
    },
  );

  test("a stray cleanup queued before a delete during the self-copy leaves the object's key alone", async () => {
    const { t, fake, objects, row, settle, ready, upload, inComponent } = setup(
      { files: minio },
    );
    const { id, key } = await ready({ contentType: "image/png" });
    // An earlier version's bytes the row still owes a delete (a stray).
    await upload("old/version", "old");
    await inComponent((ctx) =>
      ctx.db.patch(id, { strays: [{ key: "old/version" }] }),
    );
    const { atCopy, go } = slowCopy(fake);
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    await driveUntil(atCopy);
    // Housekeeping queues the stray's cleanup on the cleanup pool, and the
    // object is deleted before that cleanup runs.
    await inComponent((ctx) =>
      (ctx as unknown as Runner).runMutation(internal.housekeeping.due, {
        id,
      }),
    );
    await t.run((ctx) => objects.delete(ctx, id));
    const cleanupWork = async () =>
      (
        await (
          t as unknown as {
            runInComponent<T>(
              path: string,
              fn: (ctx: {
                db: { query(t: string): { collect(): Promise<Row[]> } };
              }) => Promise<T>,
            ): Promise<T>;
          }
        ).runInComponent("objects/cleanup", (ctx) =>
          ctx.db.query("work").collect(),
        )
      ).filter((w) => (w.fnArgs as { id?: string } | undefined)?.id === id);
    expect(await cleanupWork()).toHaveLength(1);
    const deleted = vi.spyOn(fake, "delete");
    for (let i = 0; i < 100; i++) {
      await vi.advanceTimersByTimeAsync(100);
      await new Promise((r) => realSetTimeout(r, 0));
    }
    // The cleanup ran while the copy was still in flight: the cleanup
    // pool holds no work for the row any more.
    expect(await cleanupWork()).toEqual([]);
    expect(deleted.mock.calls.map((c) => c[1])).not.toContain(key);
    expect(fake.objects.has(key)).toBe(true);
    expect(await row(id)).toMatchObject({ status: "deleting" });
    go();
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
    expect(fake.objects.has("old/version")).toBe(false);
  });

  test("a delete while the change waits on a retry: deleted once it has finished", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id, key } = await ready({ contentType: "image/png" });
    const copy = vi.spyOn(fake, "copy");
    fake.fail(
      "copy",
      1,
      new ObjectsError("PROVIDER", "InternalError", undefined, { status: 500 }),
    );
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    let failed = false;
    for (let i = 0; i < 100 && !failed; i++) {
      await vi.advanceTimersByTimeAsync(10);
      await new Promise((r) => realSetTimeout(r, 0));
      failed = copy.mock.calls.length > 0;
    }
    expect(failed).toBe(true);
    await t.run((ctx) => objects.delete(ctx, id));
    await driveUntilDeleted(fake, 500);
    expect(await row(id)).toMatchObject({ status: "deleting" });
    expect(fake.objects.has(key)).toBe(true);
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ status: "deleted" });
    expect(r?.retyping).toBeUndefined();
    expect(fake.objects.has(key)).toBe(false);
  });

  test("a marker whose change has finished holds no delete up", async () => {
    const { t, fake, objects, row, settle, ready, inComponent } = setup({
      files: minio,
    });
    const { id, key } = await ready({ contentType: "image/png" });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    const marker = (await row(id))?.retyping;
    await settle();
    // As if the change's completion never ran: its marker is left behind.
    await inComponent((ctx) => ctx.db.patch(id, { retyping: marker }));
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
  });

  test.each(["delete", "housekeeping"] as const)(
    "a %s between the change's end and its completion queues one provider delete",
    async (how) => {
      const { t, fake, objects, row, settle, ready, inComponent } = setup({
        files: minio,
      });
      const { id, key } = await ready({ contentType: "image/png" });
      await t.run((ctx) =>
        objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
      );
      const marker = (await row(id))?.retyping as { workId: string };
      await settle();
      // The pool has finished the change's work and scheduled its completion,
      // which hasn't run yet: the marker is still set.
      await inComponent((ctx) => ctx.db.patch(id, { retyping: marker }));
      if (how === "delete") {
        await t.run((ctx) => objects.delete(ctx, id));
      } else {
        // A delete that waited, found again by housekeeping's backstop.
        await inComponent((ctx) => ctx.db.patch(id, { status: "deleting" }));
        await inComponent((ctx) =>
          (ctx as unknown as Runner).runMutation(internal.housekeeping.due, {
            id,
          }),
        );
      }
      // Then the completion runs.
      await inComponent((ctx) =>
        (ctx as unknown as Runner).runMutation(
          internal.objects.retypeFinished,
          {
            workId: marker.workId,
            context: { id },
            result: { kind: "success", returnValue: null },
          },
        ),
      );
      const cleans: Row[] = [];
      for (const pool of ["objects/verify", "objects/cleanup"]) {
        cleans.push(
          ...(await (
            t as unknown as {
              runInComponent<T>(
                path: string,
                fn: (ctx: {
                  db: { query(t: string): { collect(): Promise<Row[]> } };
                }) => Promise<T>,
              ): Promise<T>;
            }
          ).runInComponent(pool, (ctx) => ctx.db.query("work").collect())),
        );
      }
      expect(
        cleans.filter(
          (w) =>
            String(w.fnName).includes("clean") &&
            (w.fnArgs as { id?: string } | undefined)?.id === id,
        ),
      ).toHaveLength(1);
      await settle();
      expect(await row(id)).toMatchObject({ status: "deleted" });
      expect(fake.objects.has(key)).toBe(false);
    },
  );

  test("a delete that waited on a change whose completion never queued it runs an hour later", async () => {
    const { t, fake, objects, row, settle, until, ready, inComponent } = setup({
      files: minio,
    });
    const other = await ready({ contentType: "image/png", key: "other.png" });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, other.id, { contentType: "image/webp" }),
    );
    const finished = (await row(other.id))?.retyping;
    await settle();
    const { id, key } = await ready({ contentType: "image/png" });
    const { atCopy, go } = slowCopy(fake);
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    await driveUntil(atCopy);
    await t.run((ctx) => objects.delete(ctx, id));
    // The change's completion won't find its own marker, so won't queue it.
    await inComponent((ctx) => ctx.db.patch(id, { retyping: finished }));
    go();
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleting" });
    await until(Date.now() + HOUR);
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
  });

  test("a delete while the change is queued leaves no marker or failure", async () => {
    const { t, objects, row, settle, ready } = setup({ files: minio });
    const { id } = await ready({ contentType: "image/png" });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { contentType: "image/webp" }),
    );
    await t.run((ctx) => objects.delete(ctx, id));
    await settle();
    const r = await row(id);
    expect(r).toMatchObject({ status: "deleted" });
    expect(r?.retyping).toBeUndefined();
    expect(r?.failure).toBeUndefined();
  });
});

describe("updateMetadata expiresAt", () => {
  test("sets an expiry on an object that had none: deleted at it", async () => {
    const { t, fake, objects, row, until, ready } = setup({ files: minio });
    const { id, key } = await ready();
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { expiresAt: NOW + HOUR }),
    );
    expect(await row(id)).toMatchObject({
      status: "ready",
      expiresAt: NOW + HOUR,
    });
    await until(NOW + HOUR - 60_000);
    expect(await row(id)).toMatchObject({ status: "ready" });
    await until(NOW + HOUR);
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
    expect(script.deleted).toMatchObject([{ id, key }]);
  });

  test("null clears an expiry: the object outlives its old time", async () => {
    const { t, objects, row, until, ready } = setup({ files: minio });
    const { id } = await ready({ expiresAt: NOW + HOUR });
    await t.run((ctx) => objects.updateMetadata(ctx, id, { expiresAt: null }));
    const r = await row(id);
    expect(r).toMatchObject({ status: "ready" });
    expect(r?.expiresAt).toBeUndefined();
    await until(NOW + 3 * HOUR);
    expect(await row(id)).toMatchObject({ status: "ready" });
  });

  test("moves an expiry earlier", async () => {
    const { t, fake, objects, row, until, ready } = setup({ files: minio });
    const { id, key } = await ready({ expiresAt: NOW + 3 * HOUR });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { expiresAt: NOW + HOUR }),
    );
    await until(NOW + HOUR);
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
    expect(script.deleted).toMatchObject([{ id, key }]);
  });

  test("the same expiry again schedules nothing more", async () => {
    const { t, objects, dues, ready } = setup({ files: minio });
    const { id } = await ready({ expiresAt: NOW + HOUR });
    const before = await dues(id);
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { expiresAt: NOW + HOUR }),
    );
    expect(await dues(id)).toEqual(before);
  });

  test("moves an expiry later: the old time finds the new one and does nothing", async () => {
    const { t, objects, row, until, ready } = setup({ files: minio });
    const { id } = await ready({ expiresAt: NOW + HOUR });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { expiresAt: NOW + 3 * HOUR }),
    );
    await until(NOW + 2 * HOUR);
    expect(await row(id)).toMatchObject({ status: "ready" });
    await until(NOW + 3 * HOUR);
    expect(await row(id)).toMatchObject({ status: "deleted" });
  });

  test("a time already past deletes the object at once", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id, key } = await ready();
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { expiresAt: NOW - HOUR }),
    );
    await settle();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
    expect(script.deleted).toMatchObject([{ id, key }]);
  });

  test("a time already past with a new type: no type copy races the delete", async () => {
    const { t, fake, objects, row, settle, ready } = setup({ files: minio });
    const { id, key } = await ready();
    const copy = vi.spyOn(fake, "copy");
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, {
        contentType: "image/webp",
        expiresAt: NOW - HOUR,
      }),
    );
    await settle();
    expect(copy).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ status: "deleted" });
    expect(fake.objects.has(key)).toBe(false);
  });

  test("a non-ready object is refused NOT_READY", async () => {
    const { t, objects, row, create } = setup({ files: minio });
    const { id } = await create();
    await expect(
      t.run((ctx) =>
        objects.updateMetadata(ctx, id, { expiresAt: NOW + HOUR }),
      ),
    ).rejects.toMatchObject({ data: { code: "NOT_READY" } });
    expect((await row(id))?.expiresAt).toBeUndefined();
  });

  test("allowed on an immutable store: deleted at it, its key still taken", async () => {
    const { t, objects, row, until, ready, create } = setup({
      files: { ...minio, immutable: true },
    });
    const { id } = await ready({ key: "a.png" });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, { expiresAt: NOW + HOUR }),
    );
    await until(NOW + HOUR);
    expect(await row(id)).toMatchObject({ status: "deleted" });
    await expect(create({ key: "a.png" })).rejects.toMatchObject({
      data: { code: "KEY_TAKEN" },
    });
  });

  test("combined with metadata in one call", async () => {
    const { t, objects, row, ready } = setup({ files: minio });
    const { id } = await ready({ metadata: { a: 1 } });
    await t.run((ctx) =>
      objects.updateMetadata(ctx, id, {
        metadata: { b: 2 },
        expiresAt: NOW + HOUR,
      }),
    );
    expect(await row(id)).toMatchObject({
      metadata: { b: 2 },
      expiresAt: NOW + HOUR,
    });
  });

  test("a time that is not finite throws a plain Error", async () => {
    const { t, objects, row, ready } = setup({ files: minio });
    const { id } = await ready();
    for (const expiresAt of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const call = t.run((ctx) =>
        objects.updateMetadata(ctx, id, { expiresAt }),
      );
      await expect(call).rejects.toThrow("expiresAt must be a finite time");
      await expect(call).rejects.not.toBeInstanceOf(ObjectsError);
    }
    expect((await row(id))?.expiresAt).toBeUndefined();
  });
});
