import { describe, expect, test } from "vitest";
import { scrub } from "./scrub.js";

// Cases reused from convex-email's src/component/credentials.test.ts.
const utf8Base64 = (s: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(s)));

describe("scrub", () => {
  test("removes raw, base64, base64url, percent-encoded and JSON-escaped echoes", () => {
    const secret = 're_k3y~~~/"x\\';
    const b64 = utf8Base64(secret);
    const forms = [
      b64.replace(/=+$/, ""),
      b64.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"),
      encodeURIComponent(secret),
      JSON.stringify(secret).slice(1, -1),
    ];
    for (const f of forms) expect(f).not.toBe(secret);
    const out = scrub(forms.join(" | "), [secret]);
    for (const f of forms) expect(out).not.toContain(f);
    expect(out).toBe(Array(4).fill("[redacted]").join(" | "));
  });

  test("a secret embedded raw is replaced", () => {
    expect(
      scrub("denied for AKIAIOSFODNN7EXAMPLE here", ["AKIAIOSFODNN7EXAMPLE"]),
    ).toBe("denied for [redacted] here");
  });

  test("a secret under 8 characters is redacted only verbatim", () => {
    expect(scrub("abc YWJj", ["abc"])).toBe("[redacted] YWJj");
  });

  test("removes a lower-case percent-encoded echo", () => {
    const secret = "re_k3y/abc+def";
    const lower = encodeURIComponent(secret).replace(/%[0-9A-F]{2}/g, (m) =>
      m.toLowerCase(),
    );
    expect(lower).toContain("%2f");
    expect(scrub(`x ${lower} y`, [secret])).toBe("x [redacted] y");
  });

  test("removes the base64 of a secret inside a longer value, at every alignment", () => {
    const secret = "sk_live_0123456789";
    for (const prefix of ["u:", "us:", "use:"]) {
      for (const suffix of ["", "!", "xyz"]) {
        const std = btoa(prefix + secret + suffix);
        const url = std.replace(/\+/g, "-").replace(/\//g, "_");
        for (const blob of [std, url]) {
          const out = scrub(`Basic ${blob}`, [secret]);
          expect(out).toContain("[redacted]");
          for (const piece of out.slice("Basic ".length).split("[redacted]")) {
            expect(piece.length).toBeLessThanOrEqual(8);
          }
        }
      }
    }
  });

  test("removes a doubly JSON-escaped secret", () => {
    const secret = 'ab"cd\\efgh';
    const once = JSON.stringify(secret).slice(1, -1);
    const twice = JSON.stringify(once).slice(1, -1);
    expect(twice).not.toBe(once);
    expect(scrub(`{"m":"${twice}"}`, [secret])).toBe('{"m":"[redacted]"}');
  });

  test("encoded forms start at 8 characters", () => {
    expect(scrub("YWJjZGVmZ2g", ["abcdefgh"])).toBe("[redacted]");
    expect(scrub("YWJjZGVmZw", ["abcdefg"])).toBe("YWJjZGVmZw");
  });

  test("empty secrets are ignored", () => {
    expect(scrub("hello", [""])).toBe("hello");
  });
});
