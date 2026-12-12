import type { PaginationOptions, PaginationResult } from "convex/server";
import { expectTypeOf, test } from "vitest";
import type {
  AdoptInput,
  AdoptOwner,
  ListPrefixInput,
  ObjectId,
  ObjectInfo,
  Objects,
  UpdateMetadataInput,
  UploadLinksInput,
  UploadTarget,
  UploadTargetInput,
} from "./index.js";

test("updateMetadata takes an expiry, or null to clear it", () => {
  expectTypeOf<UpdateMetadataInput["expiresAt"]>().toEqualTypeOf<
    number | null | undefined
  >();
});

test("listPrefix takes a store, a prefix, a tenant and pages", () => {
  expectTypeOf<ListPrefixInput>().toEqualTypeOf<{
    store: string;
    prefix: string;
    tenant?: string;
    paginationOpts: PaginationOptions;
  }>();
  expectTypeOf<
    Parameters<Objects["listPrefix"]>[1]
  >().toEqualTypeOf<ListPrefixInput>();
  expectTypeOf<Awaited<ReturnType<Objects["listPrefix"]>>>().toEqualTypeOf<
    PaginationResult<ObjectInfo>
  >();
});

test("uploadTarget takes an id, its owner and its tenant", () => {
  expectTypeOf<UploadTargetInput>().toEqualTypeOf<{
    id: ObjectId;
    owner: string;
    tenant?: string;
  }>();
  expectTypeOf<
    Parameters<Objects["uploadTarget"]>[1]
  >().toEqualTypeOf<UploadTargetInput>();
  expectTypeOf<
    Awaited<ReturnType<Objects["uploadTarget"]>>
  >().toEqualTypeOf<UploadTarget>();
});

test("uploadLinks items take an expiry, and the batch overwrite", () => {
  const base = { store: "s", owner: "o" };
  expectTypeOf({
    ...base,
    overwrite: true,
    items: [{ key: "a", contentType: "text/plain", size: 1, expiresAt: 2 }],
  }).toExtend<UploadLinksInput>();
  expectTypeOf({
    ...base,
    plainPut: true as const,
    items: [{ key: "a", expiresAt: 2 }],
  }).toExtend<UploadLinksInput>();
});

test("an adopt owner query may answer an owner with a tenant", () => {
  expectTypeOf<AdoptOwner>().toEqualTypeOf<{
    owner: string;
    tenant?: string | null;
  }>();
  type Answer = Exclude<AdoptInput["owner"], string>["_returnType"];
  expectTypeOf<Answer>().toEqualTypeOf<(string | AdoptOwner | null)[]>();
  // A query answering plain owners still fits.
  expectTypeOf<(string | null)[]>().toExtend<Answer>();
});
