import { ObjectsError } from "./types.js";

const MAX_KEY_BYTES = 1024;

/**
 * Whether `s` holds a lone surrogate, so is not well-formed Unicode.
 * `String.prototype.isWellFormed` (ES2024) is past this build's lib: in a
 * `u` regex a pair is one code point, so `\p{Cs}` matches only a lone half.
 */
const hasLoneSurrogate = (s: string) => /\p{Cs}/u.test(s);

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
  if (hasLoneSurrogate(key)) fail("not well-formed Unicode (a lone surrogate)");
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

/**
 * Throws `KEY_INVALID` for a prefix that is not well-formed Unicode (a lone
 * surrogate), as `assertSafeKey` refuses one in a key: no key holds it, and
 * `prefixRange` would bound the register's range with a malformed string.
 * `what` names the argument the message starts with.
 */
export function assertWellFormedPrefix(
  prefix: string,
  what: "prefix" | "key prefix" = "prefix",
): void {
  if (!hasLoneSurrogate(prefix)) return;
  throw new ObjectsError(
    "KEY_INVALID",
    what === "prefix"
      ? "invalid prefix: not well-formed Unicode (a lone surrogate)"
      : "invalid key prefix: not well-formed Unicode (a lone surrogate)",
  );
}

export function keyUnderPrefix(key: string, prefix: string): boolean {
  return key.startsWith(prefix);
}

/**
 * Throws `KEY_INVALID` unless `key` is safe (`assertSafeKey`) and under the
 * store's `keyPrefix`: what an app-chosen key must be, whatever the
 * register holds.
 */
export function assertStoreKey(
  store: { name: string; config: { keyPrefix: string } },
  key: string,
): void {
  assertSafeKey(key);
  const prefix = store.config.keyPrefix;
  if (!keyUnderPrefix(key, prefix)) {
    throw new ObjectsError(
      "KEY_INVALID",
      `invalid key: "${key}" is not under store "${store.name}"'s prefix "${prefix}"`,
    );
  }
}

/**
 * The half-open range `[gte, lt)` of an index on key that holds exactly the
 * keys under `prefix`, in code point order (Convex's string order): `lt` is
 * the prefix's successor, the first string past every key that starts with
 * it. Trailing U+10FFFF has none, so the code point before it is raised;
 * `""`, or a prefix of only U+10FFFF, has no upper bound (`lt` absent).
 * `prefix` must be well-formed Unicode: every caller has refused one with
 * a lone surrogate (`assertWellFormedPrefix`, through `assertPrefix` where
 * the prefix must also be under the store's), so this never throws, even
 * for a job a release before that refusal started.
 */
export function prefixRange(prefix: string): { gte: string; lt?: string } {
  const points = Array.from(prefix, (c) => c.codePointAt(0) ?? 0);
  while (points[points.length - 1] === 0x10ffff) points.pop();
  const last = points.pop();
  if (last === undefined) return { gte: prefix };
  // U+D800–U+DFFF are surrogates, no code point of a well-formed string
  // (`assertSafeKey` refuses a lone one in a key).
  const next = last === 0xd7ff ? 0xe000 : last + 1;
  return { gte: prefix, lt: String.fromCodePoint(...points, next) };
}

/**
 * Compares two keys as their UTF-8 bytes, the order S3 lists keys in (and
 * the order `convex/values`' `compareValues` gives strings). It is code
 * point order, which JS's `<` (UTF-16 code units) breaks for characters
 * past U+FFFF against U+E000–U+FFFF.
 */
export function compareUtf8(a: string, b: string): number {
  const x = a[Symbol.iterator]();
  const y = b[Symbol.iterator]();
  for (;;) {
    const p = x.next();
    const q = y.next();
    if (p.done || q.done) return p.done ? (q.done ? 0 : -1) : 1;
    const d = (p.value.codePointAt(0) ?? 0) - (q.value.codePointAt(0) ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
}
