import { describe, expect, test } from "vitest";
import {
  assertSafeKey,
  compareUtf8,
  keyUnderPrefix,
  prefixRange,
} from "./keys.js";
import { ObjectsError } from "./types.js";

describe("assertSafeKey", () => {
  test("accepts spaces, plus, unicode, = and %", () => {
    for (const key of [
      "u/a b+c/é=1.json",
      "venue=binance/day=2026-12-01/part=00.parquet",
      "u/100%25.txt",
      "a",
    ]) {
      expect(() => assertSafeKey(key)).not.toThrow();
    }
  });
  test("rejects unsafe keys with KEY_INVALID", () => {
    for (const key of [
      "",
      "/a",
      "a//b",
      "a/",
      "a/../b",
      "a/./b",
      "..",
      "a\\b",
      "a\u0007",
      "a\u007fb",
      `${"x".repeat(1024)}y`,
    ]) {
      expect(() => assertSafeKey(key), JSON.stringify(key)).toThrow(
        ObjectsError,
      );
    }
    try {
      assertSafeKey("/a");
    } catch (e) {
      expect((e as ObjectsError).data.code).toBe("KEY_INVALID");
    }
  });
  test("rejects a key that isn't well-formed UTF-16 (a lone surrogate)", () => {
    for (const key of ["a\uD800b", "a\uDC00", "\uDFFF/x", "x/\uD83D"]) {
      expect(() => assertSafeKey(key), JSON.stringify(key)).toThrow(
        "invalid key: not well-formed Unicode (a lone surrogate)",
      );
    }
    // A pair is one character, outside the BMP: fine.
    expect(() => assertSafeKey("u/😀.png")).not.toThrow();
  });
  test("the limit is 1024 UTF-8 bytes, not characters", () => {
    expect(() => assertSafeKey("x".repeat(1024))).not.toThrow();
    expect(() => assertSafeKey("é".repeat(512))).not.toThrow();
    expect(() => assertSafeKey("é".repeat(513))).toThrow(ObjectsError);
  });
});

describe("prefixes", () => {
  test("keyUnderPrefix", () => {
    expect(keyUnderPrefix("u/x", "u/")).toBe(true);
    expect(keyUnderPrefix("ux", "u/")).toBe(false);
  });
  test("prefixRange brackets every key under the prefix", () => {
    const { gte, lt } = prefixRange("u/");
    expect(gte).toBe("u/");
    expect(lt).toBe("u/\u{10FFFF}");
    for (const key of ["u/a", "u/é", "u/\u{1F600}"]) {
      expect(key >= gte && key < lt).toBe(true);
    }
    for (const key of ["u", "v/a", "t/z"]) {
      expect(key >= gte && key < lt).toBe(false);
    }
  });
});

describe("compareUtf8", () => {
  test("orders as UTF-8 bytes (S3's listing order), not UTF-16 code units", () => {
    // U+FF21 (EF BC A1) sorts before U+1F600 (F0 9F 98 80) as bytes, while
    // JS's < sees the emoji's high surrogate (D83D) first.
    const fullwidth = "u/\uFF21.bin";
    const emoji = "u/\u{1F600}.bin";
    expect(emoji < fullwidth).toBe(true);
    expect(compareUtf8(fullwidth, emoji)).toBeLessThan(0);
    expect(compareUtf8(emoji, fullwidth)).toBeGreaterThan(0);
    expect(compareUtf8(emoji, emoji)).toBe(0);
    expect(compareUtf8("a", "ab")).toBeLessThan(0);
    expect(compareUtf8("b", "ab")).toBeGreaterThan(0);
    expect(compareUtf8("", "")).toBe(0);
  });
});
