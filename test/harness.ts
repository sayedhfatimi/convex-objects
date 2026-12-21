/// <reference types="vite/client" />
import {
  type ApiFromModules,
  anyApi,
  type FilterApi,
  type FunctionReference,
  type GenericSchema,
  makeFunctionReference,
  type SchemaDefinition,
} from "convex/server";
import { convexTest, type TestConvex } from "convex-test";
import { vi } from "vitest";
import { Objects, type ObjectsOptions } from "../src/client/index.js";
import { createFakeAdapter } from "../src/providers/fake.js";
import { registerAdapter } from "../src/providers/registry.js";
import type { Capabilities } from "../src/shared/types.js";
import { register } from "../src/test.js";
import type * as appStorageModule from "./app/appStorage.js";
import type * as hooks from "./app/hooks.js";
import appSchema from "./app/schema.js";

const appModules = import.meta.glob("./app/**/*.*s");

export const credentials = makeFunctionReference<"query">(
  "credentials:get",
) as unknown as ObjectsOptions["credentials"];
/**
 * The test app's internal mutations, typed as `convex codegen` types an
 * app's `internal`: its `api.js` exports `anyApi`, which its `api.d.ts`
 * types from the modules. The test app has no generated types of its own,
 * so this one conversion stands in for that declaration.
 */
const internal = anyApi as unknown as FilterApi<
  ApiFromModules<{ hooks: typeof hooks }>,
  FunctionReference<"mutation", "internal">
>;

/** The app's own file storage functions, mounted in `test/app/appStorage.ts`, typed as codegen types `internal.appStorage`. */
export const appStorage = (
  anyApi as unknown as FilterApi<
    ApiFromModules<{ appStorage: typeof appStorageModule }>,
    FunctionReference<"query" | "mutation", "internal">
  >
).appStorage;

/** The app's hooks, declared with `vUploadedEvent` and `vDeletedEvent`: they fit the options as they are. */
export const onUploaded = internal.hooks.uploaded;
export const onDeleted = internal.hooks.deleted;

/** The test app's owner query for adoption (`owners.ts`). */
export const owners = makeFunctionReference<"query">(
  "owners:get",
) as unknown as FunctionReference<
  "query",
  "internal",
  { store: string; keys: string[] },
  (string | null)[]
>;

export const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
export const HOUR = 3_600_000;

/**
 * How far `settle` looks ahead: past a pool's retries (1, 2, 4 and 8 s, each
 * jittered up to 1.5×), well short of any row's own schedule in these tests.
 */
const SETTLE_MS = 30_000;

/** A mount of the component, its pools and their batch workers, whose scheduled functions `settle` runs too. */
const componentPaths = (name: string) =>
  [name].concat(
    ...["verify", "transfer", "callbacks", "cleanup"].map((pool) => [
      `${name}/${pool}`,
      `${name}/${pool}/batchWorker`,
    ]),
  );

export const minio = {
  provider: "minio" as const,
  endpoint: "http://127.0.0.1:9000",
  bucket: "bkt",
};

export type Row = Record<string, unknown> & { _id: string; status: string };
type Db = {
  get(id: string): Promise<Row | null>;
  patch(id: string, fields: Record<string, unknown>): Promise<void>;
  query(table: string): { collect(): Promise<Row[]> };
  system: { query(table: string): { collect(): Promise<Row[]> } };
};
type InComponent = {
  runInComponent<T>(
    path: string,
    fn: (ctx: {
      db: Db;
      storage: { store(blob: Blob): Promise<string> };
    }) => Promise<T>,
  ): Promise<T>;
};

/**
 * Drives a convex-test app's scheduled work on fake timers, reading when each
 * scheduled function (in the app, the component, its pools and their batch
 * workers) is due, so the clock moves exactly from one to the next.
 */
export function clock(
  t: TestConvex<SchemaDefinition<GenericSchema, boolean>>,
  /** The component's mount name, as registered. */
  name = "objects",
) {
  /** The earliest time any scheduled function, in the app or a component, is pending for. */
  const nextDue = async (): Promise<number | undefined> => {
    const lists: Row[][] = [
      (await t.run((ctx) =>
        ctx.db.system.query("_scheduled_functions").collect(),
      )) as unknown as Row[],
    ];
    for (const path of componentPaths(name)) {
      lists.push(
        await (t as unknown as InComponent).runInComponent(path, (ctx) =>
          ctx.db.system.query("_scheduled_functions").collect(),
        ),
      );
    }
    let next: number | undefined;
    for (const f of lists.flat()) {
      if ((f.state as { kind: string }).kind !== "pending") continue;
      const at = f.scheduledTime as number;
      if (next === undefined || at < next) next = at;
    }
    return next;
  };

  /**
   * Runs, in time order, every scheduled function due within `windowMs`
   * (pool jobs, their retries, hooks), moving the clock to each in turn;
   * later work (sweeps, expiry, purges) stays scheduled.
   */
  const settle = async (windowMs = SETTLE_MS) => {
    const until = Date.now() + windowMs;
    for (let i = 0; i < 10_000; i++) {
      await t.finishInProgressScheduledFunctions();
      const next = await nextDue();
      if (next === undefined || next > until) return;
      vi.advanceTimersByTime(Math.max(0, next - Date.now()));
    }
    throw new Error("settle: scheduled work never ran out");
  };
  /** Runs everything due up to `at` (ms since the epoch), sets the clock to `at`, then settles. */
  const until = async (at: number) => {
    await settle(at - Date.now());
    if (Date.now() < at) vi.advanceTimersByTime(at - Date.now());
    await settle();
  };
  /** `until` `ms` from now. */
  const advance = (ms: number) => until(Date.now() + ms);
  return { settle, until, advance };
}

/**
 * A convex-test app with the component, the fake adapter for every S3 store
 * and both hooks. Run with fake timers set to `NOW`.
 */
export function setup(
  stores: ObjectsOptions["stores"],
  opts: { capabilities?: Partial<Capabilities> } = {},
) {
  const fake = createFakeAdapter(opts);
  registerAdapter("s3", fake);
  const t = convexTest(appSchema, appModules);
  const component = register(t, "objects");
  const objects = new Objects(component, {
    credentials,
    stores,
    appStorage,
    onUploaded,
    onDeleted,
  });
  const inComponent = (t as unknown as InComponent).runInComponent.bind(
    t,
    "objects",
  ) as <T>(fn: Parameters<InComponent["runInComponent"]>[1]) => Promise<T>;
  const row = (id: string) => inComponent<Row | null>((ctx) => ctx.db.get(id));
  const rows = (table: string) =>
    inComponent<Row[]>((ctx) => ctx.db.query(table).collect());

  const { settle, until, advance } = clock(t);

  /** Stores bytes at `key` in the fake, as a browser's PUT would. */
  const upload = (key: string, body: string, contentType?: string) =>
    fake.put({}, key, body, {
      contentLength: body.length,
      ...(contentType === undefined ? {} : { contentType }),
    });
  const create = (
    input: Partial<Parameters<Objects["createUpload"]>[1]> = {},
  ) =>
    t.run(async (ctx) => {
      const { id, target } = await objects.createUpload(ctx, {
        store: "files",
        owner: "user_1",
        contentType: "image/png",
        size: 5,
        ...input,
      });
      const r = await objects.get(ctx, id);
      return { id, target, key: r?.key as string };
    });
  /** A `ready` object: created, its bytes stored, reported and verified. */
  const ready = async (
    input: Partial<Parameters<Objects["createUpload"]>[1]> = {},
    body = "hello",
  ) => {
    const made = await create({ size: body.length, ...input });
    await upload(made.key, body, input.contentType ?? "image/png");
    await t.run((ctx) => objects.completeUpload(ctx, { id: made.id }));
    await settle();
    return made;
  };
  /** The times `housekeeping.due` is scheduled for `id` and not yet run. */
  const dues = async (id: string) => {
    const scheduled = await inComponent<Row[]>((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    return scheduled
      .filter(
        (f) =>
          f.name === "housekeeping:due" &&
          (f.state as { kind: string }).kind === "pending" &&
          (f.args as { id: string }[])[0]?.id === id,
      )
      .map((f) => f.scheduledTime as number)
      .sort((a, b) => a - b);
  };
  return {
    t,
    fake,
    objects,
    row,
    rows,
    settle,
    until,
    advance,
    upload,
    create,
    ready,
    dues,
    inComponent,
  };
}
