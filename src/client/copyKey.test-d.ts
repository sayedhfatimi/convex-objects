import { expectTypeOf, test } from "vitest";
import type { CopyInput, MoveInput, Objects } from "./index.js";

test("copy's to takes an exact key and a content type", () => {
  expectTypeOf<CopyInput["to"]>().toEqualTypeOf<{
    store: string;
    keyPrefix?: string;
    key?: string;
    contentType?: string;
  }>();
});

test("move's input keeps the narrow to, and no owner", () => {
  expectTypeOf<MoveInput["to"]>().toEqualTypeOf<{
    store: string;
    keyPrefix?: string;
  }>();
  expectTypeOf<MoveInput["from"]>().toEqualTypeOf<CopyInput["from"]>();
  expectTypeOf<keyof MoveInput>().toEqualTypeOf<"from" | "to">();
  expectTypeOf<Parameters<Objects["move"]>[1]>().toEqualTypeOf<MoveInput>();
});
