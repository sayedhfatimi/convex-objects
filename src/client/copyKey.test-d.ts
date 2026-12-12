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

test("move's to is copy's, and it takes no owner", () => {
  expectTypeOf<MoveInput["to"]>().toEqualTypeOf<CopyInput["to"]>();
  expectTypeOf<MoveInput["from"]>().toEqualTypeOf<CopyInput["from"]>();
  expectTypeOf<keyof MoveInput>().toEqualTypeOf<"from" | "to">();
  expectTypeOf<Parameters<Objects["move"]>[1]>().toEqualTypeOf<MoveInput>();
});
