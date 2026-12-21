import type { GenericDataModel, GenericMutationCtx } from "convex/server";
import type { GenericId } from "convex/values";
import { expect, vi } from "vitest";
import type { ObjectId } from "../src/shared/types.js";
import * as appStorageModule from "./app/appStorage.js";
import type { Row, setup } from "./harness.js";

/**
 * Helpers for tests of app stores: the app's own file storage (the test
 * app's `_storage`), as the app and its browsers reach it.
 */

/** An app store's declaration. */
export const app = { provider: "app" as const };

type Harness = ReturnType<typeof setup>;

/**
 * What a function run in the app (or the component) sees: a mutation's
 * context, with the storage calls convex-test serves to every function.
 */
export type AppCtx = GenericMutationCtx<GenericDataModel> & {
  storage: {
    store(blob: Blob): Promise<string>;
    get(id: string): Promise<Blob | null>;
  };
};

/**
 * Runs `fn` in the app, even when called from inside a component's
 * function: `t.run` runs in the caller's component, so a `fetch` stub the
 * component's action calls names the app (the root component) explicitly.
 */
export const inApp = <T>(h: Harness, fn: (ctx: AppCtx) => Promise<T>) =>
  (
    h.t as unknown as {
      runInComponent(path: string, fn: (ctx: AppCtx) => Promise<T>): Promise<T>;
    }
  ).runInComponent("", fn);

/** `inApp`'s counterpart in the component. */
const inComponent = <T>(h: Harness, fn: (ctx: AppCtx) => Promise<T>) =>
  (
    h.t as unknown as {
      runInComponent(path: string, fn: (ctx: AppCtx) => Promise<T>): Promise<T>;
    }
  ).runInComponent("objects", fn);

/** The app's own `_storage` rows. */
export const appFiles = (h: Harness) =>
  inApp(
    h,
    async (ctx) =>
      (await ctx.db.system.query("_storage").collect()) as unknown as Row[],
  );

/** The ids of the app's own files, sorted. */
export const appFileIds = async (h: Harness) =>
  (await appFiles(h)).map((f) => f._id).sort();

/** The ids of the component's own files, sorted. */
export const componentFileIds = async (h: Harness) =>
  (
    await h.inComponent<Row[]>((ctx) =>
      ctx.db.system.query("_storage").collect(),
    )
  )
    .map((f) => f._id)
    .sort();

/**
 * A file stored in the app's own storage, as the browser's POST to its
 * upload URL would; `type: null` stores it without a type.
 */
export const storeInApp = (
  h: Harness,
  body: string,
  type: string | null = "text/plain",
) =>
  inApp(h, (ctx) =>
    ctx.storage.store(new Blob([body], type === null ? {} : { type })),
  );

/** A file stored in the component's own storage. */
export const storeInComponent = (
  h: Harness,
  body: string,
  type = "text/plain",
) =>
  h.inComponent<string>((ctx) => ctx.storage.store(new Blob([body], { type })));

/** The app deletes one of its files itself. */
export const deleteInApp = (h: Harness, id: string) =>
  inApp(h, (ctx) => ctx.storage.delete(id as GenericId<"_storage">));

/** A `pending` upload in `store`, made from a mutation. */
export const createIn = (
  h: Harness,
  store: string,
  size = 5,
  o: { contentType?: string; expiresAt?: number } = {},
) =>
  h.t.run((ctx) =>
    h.objects.createUpload(ctx, {
      store,
      owner: "user_1",
      contentType: o.contentType ?? "text/plain",
      size,
      ...(o.expiresAt === undefined ? {} : { expiresAt: o.expiresAt }),
    }),
  );

/** Reports a Convex-style upload's file by its storage id. */
export const complete = (h: Harness, id: ObjectId, storageId: string) =>
  h.t.run((ctx) => h.objects.completeUpload(ctx, { id, storageId }));

/**
 * A `ready` object in `store`, uploaded and verified: its file stored by
 * `put` (the app's storage unless given) and completed by its id.
 */
export async function readyIn(
  h: Harness,
  store: string,
  body: string,
  o: {
    expiresAt?: number;
    put?: (h: Harness, body: string) => Promise<string>;
  } = {},
) {
  const { id } = await createIn(h, store, body.length, o);
  const storageId = await (o.put ?? storeInApp)(h, body);
  await complete(h, id, storageId);
  await h.settle();
  expect(await h.row(id)).toMatchObject({ status: "ready", key: storageId });
  return { id, storageId };
}

/** Opens a replacement of `id` (a Convex-style upload: its file is reported by id). */
export const replace = (h: Harness, id: ObjectId, size: number) =>
  h.t.run((ctx) =>
    h.objects.replace(ctx, id, { contentType: "text/plain", size }),
  );

/** The tail of a failure that left a caller-named file in the app's storage. */
export const left = (id: string) =>
  `; the file ${id} was left in the app's storage`;

/** The app upload URLs `serveConvexStorage` tells from the component's. */
const APP_UPLOADS = "https://app.test/upload";

/**
 * Serves Convex storage over `fetch` as a backend does, for the app's
 * storage and the component's: a POST to an upload URL stores its body
 * (in the app's storage for the app's upload URLs, which this marks, else
 * in the component's) and answers its storage id; a GET of a serving URL
 * answers the file. `stored` may change what is stored (a backend that
 * keeps other bytes); `posted` runs after; `get` answers any other GET.
 */
export function serveConvexStorage(
  h: Harness,
  o: {
    stored?: (bytes: Blob) => Blob;
    posted?: (storageId: string) => Promise<void>;
    get?: (url: string) => Response | undefined;
  } = {},
) {
  vi.spyOn(
    appStorageModule.uploadUrl as unknown as { _handler: () => unknown },
    "_handler",
  ).mockImplementation(async () => `${APP_UPLOADS}?token=${Math.random()}`);
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        const type = new Headers(init.headers).get("content-type") ?? "";
        const sent = await new Response(init.body as BodyInit).blob();
        const blob = new Blob([o.stored?.(sent) ?? sent], { type });
        const storageId = await (url.startsWith(APP_UPLOADS)
          ? inApp
          : inComponent)(h, (ctx) => ctx.storage.store(blob));
        await o.posted?.(storageId);
        return Response.json({ storageId });
      }
      const answer = o.get?.(url);
      if (answer !== undefined) return answer;
      for (const from of [inApp, inComponent]) {
        const bytes = await from(h, async (ctx) => {
          for (const f of await ctx.db.system.query("_storage").collect()) {
            if ((await ctx.storage.getUrl(f._id)) !== url) continue;
            // A function returns bytes, not a Blob.
            return await (await ctx.storage.get(f._id))?.arrayBuffer();
          }
          return undefined;
        });
        if (bytes !== undefined) return new Response(bytes);
      }
      return new Response(null, { status: 404 });
    },
  );
}

/** Counts the files the app's `deleteFiles` is asked to remove. */
export const deletesAsked = () => {
  const handler = vi.spyOn(
    appStorageModule.deleteFiles as unknown as { _handler: () => unknown },
    "_handler",
  );
  return () =>
    handler.mock.calls.flatMap(
      (c) => (c as unknown as [unknown, { ids: string[] }])[1].ids,
    );
};
