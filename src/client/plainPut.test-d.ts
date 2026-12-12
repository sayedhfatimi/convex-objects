import { expectTypeOf, test } from "vitest";
import type { CreateUploadInput, UploadLinksInput } from "./index.js";

test("plainPut is an optional boolean on createUpload and uploadLinks", () => {
  expectTypeOf<CreateUploadInput["plainPut"]>().toEqualTypeOf<
    boolean | undefined
  >();
  expectTypeOf<UploadLinksInput["plainPut"]>().toEqualTypeOf<
    boolean | undefined
  >();
});
