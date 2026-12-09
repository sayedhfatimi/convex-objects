import { ObjectsError } from "./types.js";

const MAX_KEY_BYTES = 1024;

/**
 * Throws `KEY_INVALID` unless `key` is safe to register and sign: no control
 * characters, no backslash, no empty, `.` or `..` segment (so no leading `/`
 * and no `//`), at most 1024 UTF-8 bytes. `%`, spaces, `+`, `=` and unicode
 * are allowed (they round-trip through signing).
 */
export function assertSafeKey(key: string): void {
  const fail = (why: string): never => {
    throw new ObjectsError("KEY_INVALID", `invalid key: ${why}`);
  };
  if (key === "") fail("empty");
  if (new TextEncoder().encode(key).length > MAX_KEY_BYTES) {
    fail(`longer than ${MAX_KEY_BYTES} bytes`);
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
  if (/[\u0000-\u001f\u007f]/.test(key)) fail("control character");
  if (key.includes("\\")) fail("backslash");
  for (const segment of key.split("/")) {
    if (segment === "") fail("empty segment (leading, trailing or double /)");
    if (segment === "." || segment === "..") fail('"." or ".." segment');
  }
}

export function keyUnderPrefix(key: string, prefix: string): boolean {
  return key.startsWith(prefix);
}

/** The half-open range `[gte, lt)` of an index on key that holds exactly the keys under `prefix`. */
export function prefixRange(prefix: string): { gte: string; lt: string } {
  return { gte: prefix, lt: `${prefix}\u{10FFFF}` };
}
