import {
  type ApiFromModules,
  type FilterApi,
  type FunctionReference,
  internalMutationGeneric,
} from "convex/server";
import { describe, expectTypeOf, test } from "vitest";
import {
  type ObjectId,
  type ObjectsOptions,
  vDeletedEvent,
  vUploadedEvent,
} from "./index.js";

/** An app's hooks, declared as the validators' docs say. */
const uploaded = internalMutationGeneric({
  args: vUploadedEvent,
  handler: async (_ctx, event) => {
    expectTypeOf(event.id).toEqualTypeOf<ObjectId>();
    return null;
  },
});
const deleted = internalMutationGeneric({
  args: vDeletedEvent,
  handler: async (_ctx, event) => {
    expectTypeOf(event.id).toEqualTypeOf<ObjectId>();
    return null;
  },
});

/** The app's `internal`, as `convex codegen` types it for a `hooks.ts` holding both. */
type Internal = FilterApi<
  ApiFromModules<{
    hooks: { uploaded: typeof uploaded; deleted: typeof deleted };
  }>,
  FunctionReference<"mutation", "internal">
>;

describe("hook validators", () => {
  test("an app's hooks fit the hook options without a cast", () => {
    expectTypeOf<Internal["hooks"]["uploaded"]>().toExtend<
      NonNullable<ObjectsOptions["onUploaded"]>
    >();
    expectTypeOf<Internal["hooks"]["deleted"]>().toExtend<
      NonNullable<ObjectsOptions["onDeleted"]>
    >();
  });
});
