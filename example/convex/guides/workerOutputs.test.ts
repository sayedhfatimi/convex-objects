/// <reference types="vite/client" />
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createFakeAdapter } from "../../../src/providers/fake.js";
import {
  registerAdapter,
  resetAdapters,
} from "../../../src/providers/registry.js";
import type { ObjectId, UploadTarget } from "../../../src/shared/types.js";
import { register } from "../../../src/test.js";
import { clock, HOUR, NOW } from "../../../test/harness.js";
import { api } from "../_generated/api.js";
import exampleSchema from "../schema.js";
import { objects, workers } from "./workerOutputs.js";

// From the project root: a glob through `../` keys this folder as `./`.
const modules = import.meta.glob([
  "/example/convex/**/*.*s",
  "!/example/convex/**/*.test.ts",
]);

// The guide's table, next to the example app's own.
const schema = defineSchema({ ...exampleSchema.tables, workers });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("R2_ACCESS_KEY_ID", "r2-key");
  vi.stubEnv("R2_SECRET_ACCESS_KEY", "r2-secret");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetAdapters();
});

/** The key a fake single-PUT target writes: `fake://put/<key>?…`. */
function keyOf(target: UploadTarget): string {
  if (target.kind !== "put") throw new Error(`a ${target.kind} target`);
  const path = target.url.slice("fake://put/".length).split("?")[0] ?? "";
  return path.split("/").map(decodeURIComponent).join("/");
}

const FILES = ["00.parquet", "01.parquet", "02.parquet"].map((name) => ({
  name,
  contentType: "application/octet-stream",
  size: 4,
}));

function setup() {
  const fake = createFakeAdapter();
  registerAdapter("s3", fake);
  const t = convexTest(schema, modules);
  register(t, "workerOutputs");
  const { settle, advance } = clock(t, "workerOutputs");
  const ingest = t.withIdentity({
    subject: "svc-ingest-1",
    tokenIdentifier: "iss|svc-ingest-1",
  });
  const person = t.withIdentity({ subject: "ann", tokenIdentifier: "iss|ann" });
  const info = (id: string) =>
    t.run(async (ctx) => await objects.get(ctx, id as ObjectId));
  const hire = () =>
    t.run(async (ctx) => {
      await ctx.db.insert("workers", {
        tokenIdentifier: "iss|svc-ingest-1",
        name: "ingest-1",
      });
    });
  /** The worker's PUT of each target. */
  const send = async (targets: UploadTarget[]) => {
    for (const target of targets) {
      await fake.put({}, keyOf(target), "data", {
        contentLength: 4,
        contentType: "application/octet-stream",
      });
    }
  };
  return { t, fake, settle, advance, ingest, person, info, hire, send };
}

describe("guide: worker outputs", () => {
  test("a worker registers a run's files, sends them and reports them in one batch", async () => {
    const { ingest, person, info, hire, send, settle } = setup();
    await hire();
    const { ids, targets } = await ingest.action(
      api.guides.workerOutputs.outputLinks,
      { run: "2026-12-09T12", files: FILES },
    );
    expect(ids).toHaveLength(3);
    expect(targets.map(keyOf)).toEqual([
      "runs/ingest-1/2026-12-09T12/00.parquet",
      "runs/ingest-1/2026-12-09T12/01.parquet",
      "runs/ingest-1/2026-12-09T12/02.parquet",
    ]);
    await send(targets);
    await ingest.mutation(api.guides.workerOutputs.outputsSent, { ids });
    await settle();
    for (const id of ids) {
      expect(await info(id)).toMatchObject({
        status: "ready",
        owner: "ingest-1",
      });
    }
    const links = await person.query(api.guides.workerOutputs.runLinks, {
      worker: "ingest-1",
      run: "2026-12-09T12",
      names: ["00.parquet", "99.parquet"],
      at: NOW,
    });
    expect(links[0]).toMatch(/^fake:\/\/get\//);
    expect(links[1]).toBeNull();
  });

  test("outputs a worker never reports are completed by the sweep", async () => {
    const { ingest, info, hire, send, advance } = setup();
    await hire();
    const { ids, targets } = await ingest.action(
      api.guides.workerOutputs.outputLinks,
      { run: "r1", files: FILES },
    );
    await send(targets);
    await advance(3 * HOUR); // past the store's pendingTtl of 2 h
    for (const id of ids) {
      expect(await info(id)).toMatchObject({ status: "ready" });
    }
  });

  test("the manifest is written in one step, and rewriting it keeps its id", async () => {
    const { fake, ingest, info, hire, settle } = setup();
    await hire();
    const first = await ingest.action(api.guides.workerOutputs.writeManifest, {
      run: "r1",
      manifest: '{"files":3}',
    });
    await settle();
    const again = await ingest.action(api.guides.workerOutputs.writeManifest, {
      run: "r1",
      manifest: '{"files":4}',
    });
    await settle();
    expect(again).toBe(first);
    expect(await info(first)).toMatchObject({
      key: "runs/ingest-1/r1/manifest.json",
      status: "ready",
    });
    expect(
      new TextDecoder().decode(
        fake.objects.get("runs/ingest-1/r1/manifest.json")?.body,
      ),
    ).toBe('{"files":4}');
  });

  test("only a worker writes, and only its own outputs", async () => {
    const { t, ingest, person, hire } = setup();
    await hire();
    await expect(
      person.action(api.guides.workerOutputs.outputLinks, {
        run: "r1",
        files: FILES,
      }),
    ).rejects.toThrow(/not a worker/);
    await expect(
      t.action(api.guides.workerOutputs.writeManifest, {
        run: "r1",
        manifest: "{}",
      }),
    ).rejects.toThrow(/not signed in/);
    await expect(
      t.query(api.guides.workerOutputs.runLinks, {
        worker: "ingest-1",
        run: "r1",
        names: [],
        at: NOW,
      }),
    ).rejects.toThrow(/not signed in/);
    const { ids } = await ingest.action(api.guides.workerOutputs.outputLinks, {
      run: "r1",
      files: FILES,
    });
    await t.run(async (ctx) => {
      await ctx.db.insert("workers", {
        tokenIdentifier: "iss|svc-ingest-2",
        name: "ingest-2",
      });
    });
    const other = t.withIdentity({
      subject: "svc-ingest-2",
      tokenIdentifier: "iss|svc-ingest-2",
    });
    await expect(
      other.mutation(api.guides.workerOutputs.outputsSent, { ids }),
    ).rejects.toThrow(/not this worker's output/);
  });
});
