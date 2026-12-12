import { describe, expect, test } from "vitest";
import {
  assertSafeKey,
  assertWellFormedPrefix,
  compareUtf8,
  keyUnderPrefix,
  prefixRange,
} from "./keys.js";
import { ObjectsError } from "./types.js";

describe("assertWellFormedPrefix", () => {
  test("refuses a lone surrogate anywhere, KEY_INVALID, naming the argument", () => {
    for (const prefix of ["a\uD800", "\uDC00", "u/\uD83D", "x\uDFFFy/"]) {
      expect(
        () => assertWellFormedPrefix(prefix),
        JSON.stringify(prefix),
      ).toThrow("invalid prefix: not well-formed Unicode (a lone surrogate)");
    }
    expect(() => assertWellFormedPrefix("\uD800", "key prefix")).toThrow(
      "invalid key prefix: not well-formed Unicode (a lone surrogate)",
    );
    try {
      assertWellFormedPrefix("\uD800");
    } catch (e) {
      expect((e as ObjectsError).data.code).toBe("KEY_INVALID");
    }
  });
  test('takes a pair, "" and any other prefix', () => {
    for (const prefix of ["", "u/😀", "a/\u{10FFFF}", "a", "/", "a//"]) {
      expect(() => assertWellFormedPrefix(prefix)).not.toThrow();
    }
  });
});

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
  test("prefixRange brackets exactly the keys under the prefix, in code point order", () => {
    const within = (key: string, r: { gte: string; lt?: string }) =>
      compareUtf8(key, r.gte) >= 0 &&
      (r.lt === undefined || compareUtf8(key, r.lt) < 0);
    const r = prefixRange("u/");
    expect(r).toEqual({ gte: "u/", lt: "u0" });
    for (const key of [
      "u/a",
      "u/é",
      "u/\u{1F600}",
      "u/\u{10FFFF}",
      "u/\u{10FFFF}x",
      "u/\u{10FFFF}\u{10FFFF}",
    ]) {
      expect(within(key, r)).toBe(true);
    }
    for (const key of ["u", "u0", "v/a", "t/z"]) {
      expect(within(key, r)).toBe(false);
    }
  });

  test("prefixRange's upper bound is the prefix's code point successor", () => {
    // Trailing U+10FFFF has no successor: the one before it is raised.
    expect(prefixRange("a\u{10FFFF}").lt).toBe("b");
    expect(prefixRange("a\u{10FFFF}\u{10FFFF}").lt).toBe("b");
    // The surrogates are no code points a key holds: U+D7FF's next is U+E000.
    expect(prefixRange("a\uD7FF").lt).toBe("a\uE000");
    // Past U+FFFF the successor is one code point, not a UTF-16 unit.
    expect(prefixRange("a\uFFFF").lt).toBe("a\u{10000}");
    expect(prefixRange("a\u{1F600}").lt).toBe("a\u{1F601}");
  });

  test("prefixRange has no upper bound for the empty prefix, or one of only U+10FFFF", () => {
    expect(prefixRange("")).toEqual({ gte: "" });
    expect(prefixRange("\u{10FFFF}")).toEqual({ gte: "\u{10FFFF}" });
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
