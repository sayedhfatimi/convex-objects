import { expectTypeOf, test } from "vitest";
import type { CreateUploadInput, UploadLinksInput } from "./index.js";

const base = { store: "s", owner: "o", size: 1 };

test("createUpload needs a contentType unless plainPut is true", () => {
  expectTypeOf({
    ...base,
    contentType: "text/plain",
  }).toExtend<CreateUploadInput>();
  expectTypeOf({
    ...base,
    contentType: "text/plain",
    plainPut: true as const,
  }).toExtend<CreateUploadInput>();
  expectTypeOf({
    ...base,
    plainPut: true as const,
  }).toExtend<CreateUploadInput>();
  expectTypeOf(base).not.toExtend<CreateUploadInput>();
  expectTypeOf({ ...base, plainPut: false }).not.toExtend<CreateUploadInput>();
});

test("uploadLinks items need a contentType unless plainPut is true", () => {
  const items = [{ key: "a" }];
  expectTypeOf({
    store: "s",
    owner: "o",
    items: [{ key: "a", contentType: "text/plain" }],
  }).toExtend<UploadLinksInput>();
  expectTypeOf({
    store: "s",
    owner: "o",
    plainPut: true as const,
    items,
  }).toExtend<UploadLinksInput>();
  expectTypeOf({
    store: "s",
    owner: "o",
    items,
  }).not.toExtend<UploadLinksInput>();
});
