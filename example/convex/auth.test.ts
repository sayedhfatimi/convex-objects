/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { register } from "../../src/test.js";
import { api } from "./_generated/api.js";
import { AUDIENCE, ISSUER, publicJwk } from "./auth.js";
import schema from "./schema.js";

const modules = import.meta.glob(["./**/*.*s", "!./**/*.test.ts"]);

const EC = { name: "ECDSA", namedCurve: "P-256" } as const;

afterEach(() => {
  vi.unstubAllEnvs();
});

async function newKey(): Promise<JsonWebKey> {
  const pair = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]);
  return await crypto.subtle.exportKey("jwk", pair.privateKey);
}

function setup() {
  const t = convexTest(schema, modules);
  register(t, "objects");
  return t;
}

const decode = (part: string) =>
  JSON.parse(
    new TextDecoder().decode(
      Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
        c.charCodeAt(0),
      ),
    ),
  );

describe("anonymous sign-in", () => {
  test("signs an ES256 token for a fresh subject, verifiable with the public key", async () => {
    const jwk = await newKey();
    vi.stubEnv("EXAMPLE_AUTH_KEY", JSON.stringify(jwk));
    const t = setup();
    const token = await t.action(api.auth.signIn, {});
    const [header, payload, signature] = token.split(".");
    expect(decode(header)).toMatchObject({ alg: "ES256", kid: "example" });
    const claims = decode(payload);
    expect(claims).toMatchObject({ iss: ISSUER, aud: AUDIENCE });
    expect(claims.sub).toMatch(/^anon-/);
    const key = await crypto.subtle.importKey(
      "jwk",
      publicJwk(jwk),
      EC,
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      Uint8Array.from(
        atob(signature.replace(/-/g, "+").replace(/_/g, "/")),
        (c) => c.charCodeAt(0),
      ),
      new TextEncoder().encode(`${header}.${payload}`),
    );
    expect(valid).toBe(true);
    // Another sign-in is another subject.
    const other = decode((await t.action(api.auth.signIn, {})).split(".")[1]);
    expect(other.sub).not.toBe(claims.sub);
  });

  test("a previous token keeps its subject; one signed by another key does not", async () => {
    const jwk = await newKey();
    vi.stubEnv("EXAMPLE_AUTH_KEY", JSON.stringify(jwk));
    const t = setup();
    const first = await t.action(api.auth.signIn, {});
    const again = await t.action(api.auth.signIn, { previous: first });
    expect(decode(again.split(".")[1]).sub).toBe(
      decode(first.split(".")[1]).sub,
    );

    vi.stubEnv("EXAMPLE_AUTH_KEY", JSON.stringify(await newKey()));
    const rotated = await t.action(api.auth.signIn, { previous: first });
    expect(decode(rotated.split(".")[1]).sub).not.toBe(
      decode(first.split(".")[1]).sub,
    );
    const forged = await t.action(api.auth.signIn, {
      previous: `${first.split(".").slice(0, 2).join(".")}.AAAA`,
    });
    expect(decode(forged.split(".")[1]).sub).not.toBe(
      decode(first.split(".")[1]).sub,
    );
  });

  test("the JWKS route serves the public half of the key, nothing without one", async () => {
    const jwk = await newKey();
    vi.stubEnv("EXAMPLE_AUTH_KEY", JSON.stringify(jwk));
    const t = setup();
    const res = await t.fetch("/.well-known/jwks.json");
    expect(res.status).toBe(200);
    const { keys } = (await res.json()) as { keys: JsonWebKey[] };
    expect(keys).toEqual([
      { ...publicJwk(jwk), kid: "example", alg: "ES256", use: "sig" },
    ]);
    expect(keys[0]).not.toHaveProperty("d");
    vi.stubEnv("EXAMPLE_AUTH_KEY", "");
    expect(await (await t.fetch("/.well-known/jwks.json")).json()).toEqual({
      keys: [],
    });
  });

  test("without EXAMPLE_AUTH_KEY sign-in throws", async () => {
    vi.stubEnv("EXAMPLE_AUTH_KEY", "");
    const t = setup();
    await expect(t.action(api.auth.signIn, {})).rejects.toThrow(
      /EXAMPLE_AUTH_KEY is not set/,
    );
  });
});
