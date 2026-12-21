import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import { describe, expectTypeOf, test } from "vitest";
import {
  type AppStorageApi,
  type AppStorageHandles,
  appStorageFunctions,
  type FileMeta,
  type ObjectId,
  type ObjectInfo,
  type ObjectRef,
  type Objects,
  type ObjectsOptions,
  type ProviderName,
  type RegisterInput,
  type StoreConfig,
  type StoreInput,
} from "./index.js";

/** The app's `internal`, as `convex codegen` types it for a module that mounts the factory. */
const mounted = appStorageFunctions();
type Internal = FilterApi<
  ApiFromModules<{ appStorage: typeof mounted }>,
  FunctionReference<"query" | "mutation", "internal">
>;

describe("appStorageFunctions", () => {
  test("the module it mounts in fits the appStorage option without a cast", () => {
    expectTypeOf<Internal["appStorage"]>().toExtend<AppStorageApi>();
    expectTypeOf<Internal["appStorage"]>().toExtend<
      NonNullable<ObjectsOptions["appStorage"]>
    >();
  });

  test("each function has the documented arguments and result", () => {
    expectTypeOf<AppStorageApi["fileUrls"]["_returnType"]>().toEqualTypeOf<
      (string | null)[]
    >();
    expectTypeOf<AppStorageApi["fileMeta"]["_returnType"]>().toEqualTypeOf<
      (FileMeta | null)[]
    >();
    expectTypeOf<AppStorageApi["filePage"]["_returnType"]>().toEqualTypeOf<{
      files: (FileMeta & { id: string })[];
      cursor: string | null;
    }>();
    expectTypeOf<
      AppStorageApi["deleteFiles"]["_returnType"]
    >().toEqualTypeOf<null>();
    expectTypeOf<
      AppStorageApi["uploadUrl"]["_returnType"]
    >().toEqualTypeOf<string>();
  });
});

describe("app stores", () => {
  test("`app` is a provider, and a store carries its handles", () => {
    expectTypeOf<"app">().toExtend<ProviderName>();
    expectTypeOf<StoreConfig["appStorage"]>().toEqualTypeOf<
      AppStorageHandles | undefined
    >();
    expectTypeOf<AppStorageHandles>().toEqualTypeOf<{
      uploadUrl: string;
      fileUrls: string;
      fileMeta: string;
      filePage: string;
      deleteFiles: string;
    }>();
  });

  test("a declaration can't carry the handles", () => {
    expectTypeOf<keyof StoreInput>().not.toExtend<"appStorage">();
    expectTypeOf<
      "appStorage" extends keyof StoreInput ? true : false
    >().toEqualTypeOf<false>();
    expectTypeOf({ provider: "app" as const }).toExtend<StoreInput>();
  });
});

describe("register and forget", () => {
  test("RegisterInput", () => {
    expectTypeOf<RegisterInput>().toEqualTypeOf<{
      store: string;
      key: string;
      owner: string;
      tenant?: string;
      metadata?: Record<string, unknown>;
      expiresAt?: number;
    }>();
  });

  test("register takes the input and answers the id; forget takes a ref", () => {
    expectTypeOf<
      Parameters<Objects["register"]>[1]
    >().toEqualTypeOf<RegisterInput>();
    expectTypeOf<
      Awaited<ReturnType<Objects["register"]>>
    >().toEqualTypeOf<ObjectId>();
    expectTypeOf<Parameters<Objects["forget"]>[1]>().toEqualTypeOf<ObjectRef>();
    expectTypeOf<
      Awaited<ReturnType<Objects["forget"]>>
    >().toEqualTypeOf<void>();
  });

  test("a forgotten object says so; a provider listing carries the type", () => {
    expectTypeOf<ObjectInfo["forgotten"]>().toEqualTypeOf<true | undefined>();
    type Item = Awaited<ReturnType<Objects["listProvider"]>>["items"][number];
    expectTypeOf<Item["contentType"]>().toEqualTypeOf<string | undefined>();
  });
});
