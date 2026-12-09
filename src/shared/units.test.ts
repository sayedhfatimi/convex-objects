import { describe, expect, test } from "vitest";
import { parseDuration, parseSize } from "./units.js";

describe("parseSize", () => {
  test("decimal and binary units", () => {
    expect(parseSize("2 GB")).toBe(2_000_000_000);
    expect(parseSize("2 GiB")).toBe(2_147_483_648);
    expect(parseSize("50 mb")).toBe(50_000_000);
    expect(parseSize("1.5 KiB")).toBe(1536);
  });
  test("bare numbers are bytes", () => {
    expect(parseSize(1234)).toBe(1234);
    expect(parseSize("1234")).toBe(1234);
  });
  test("unknown unit or junk throws", () => {
    expect(() => parseSize("2 XB")).toThrow();
    expect(() => parseSize("big")).toThrow();
    expect(() => parseSize(-1)).toThrow();
  });
});

describe("parseDuration", () => {
  test("units in seconds", () => {
    expect(parseDuration("30s")).toBe(30);
    expect(parseDuration("15m")).toBe(900);
    expect(parseDuration("1h")).toBe(3600);
    expect(parseDuration("7d")).toBe(604_800);
    expect(parseDuration(90)).toBe(90);
  });
  test("zero and junk throw", () => {
    expect(() => parseDuration("0s")).toThrow();
    expect(() => parseDuration("1w")).toThrow();
    expect(() => parseDuration(0)).toThrow();
  });
});
