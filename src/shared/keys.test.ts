import { describe, expect, test } from "vitest";
import { assertSafeKey, keyUnderPrefix, prefixRange } from "./keys.js";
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
