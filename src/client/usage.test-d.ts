import { expectTypeOf, test } from "vitest";
import type { ObjectInfo, Objects, QuotaUsage } from "./index.js";

test("ObjectInfo.declaredSize is an optional number", () => {
  expectTypeOf<ObjectInfo["declaredSize"]>().toEqualTypeOf<
    number | undefined
  >();
});

test("usage returns the settled contract's shape, or null", () => {
  type Limits = { bytes?: number; count?: number };
  expectTypeOf<QuotaUsage>().toEqualTypeOf<{
    owner?: { bytes: number; count: number; limits: Limits };
    tenant?: { bytes: number; count: number; limits: Limits };
  }>();
  expectTypeOf<
    Awaited<ReturnType<Objects["usage"]>>
  >().toEqualTypeOf<QuotaUsage | null>();
  expectTypeOf<Parameters<Objects["usage"]>[1]>().toEqualTypeOf<{
    store: string;
    owner: string;
    tenant?: string;
  }>();
});
