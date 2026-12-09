/**
 * Anonymous sign-in for the example page, so its functions have a caller to
 * authorise (`ctx.auth`). Not part of the component: a real app uses its own
 * auth provider. Each new browser gets a random subject in a token this app
 * signs (ES256) with `EXAMPLE_AUTH_KEY`, a private JWK that
 * `scripts/probes-up.sh` generates; `http.ts` serves its public half at
 * `JWKS_PATH`, which `auth.config.ts` trusts.
 */
import { v } from "convex/values";
import { action } from "./_generated/server";

export const ISSUER = "https://anonymous.convex-objects.example";
export const AUDIENCE = "convex-objects-example";
export const KID = "example";
export const JWKS_PATH = "/.well-known/jwks.json";
const LIFETIME_S = 7 * 24 * 60 * 60;
const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGNATURE = { name: "ECDSA", hash: "SHA-256" } as const;

/** `EXAMPLE_AUTH_KEY` parsed, or `null` when unset. */
export function authKey(): JsonWebKey | null {
  const raw = process.env.EXAMPLE_AUTH_KEY;
  return raw ? (JSON.parse(raw) as JsonWebKey) : null;
}

/** The public half of a private EC JWK. */
export function publicJwk({ kty, crv, x, y }: JsonWebKey): JsonWebKey {
  return { kty, crv, x, y };
}

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const fromBase64url = (s: string): Uint8Array<ArrayBuffer> => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
};

const encodeJson = (o: object) =>
  base64url(new TextEncoder().encode(JSON.stringify(o)));

/** The subject of a token this app signed (expired or not), else `null`. */
async function subjectOf(
  jwk: JsonWebKey,
  token: string,
): Promise<string | null> {
  const [header, payload, signature] = token.split(".");
  if (!header || !payload || !signature) return null;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      publicJwk(jwk),
      ALGORITHM,
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      SIGNATURE,
      key,
      fromBase64url(signature),
      new TextEncoder().encode(`${header}.${payload}`),
    );
    if (!valid) return null;
    const claims = JSON.parse(
      new TextDecoder().decode(fromBase64url(payload)),
    ) as { iss?: unknown; sub?: unknown };
    return claims.iss === ISSUER && typeof claims.sub === "string"
      ? claims.sub
      : null;
  } catch {
    return null;
  }
}

/**
 * A token for a new anonymous subject, or for the same subject again when
 * `previous` is a token this app signed (so a page keeps its objects across
 * token refreshes). Nobody can choose a subject.
 *
 * DEMO ONLY: anyone may call this and get an identity, so it authenticates
 * nobody. It exists so the example page has a `ctx.auth` subject to
 * authorise; do not copy it into a real app, which uses its own auth
 * provider (Clerk, Convex Auth, …).
 */
export const signIn = action({
  args: { previous: v.optional(v.string()) },
  handler: async (_ctx, { previous }): Promise<string> => {
    const jwk = authKey();
    if (jwk === null) {
      throw new Error(
        "EXAMPLE_AUTH_KEY is not set: scripts/probes-up.sh prints one",
      );
    }
    const subject =
      (previous === undefined ? null : await subjectOf(jwk, previous)) ??
      `anon-${crypto.randomUUID()}`;
    const now = Math.floor(Date.now() / 1000);
    const input = `${encodeJson({ alg: "ES256", typ: "JWT", kid: KID })}.${encodeJson(
      {
        iss: ISSUER,
        aud: AUDIENCE,
        sub: subject,
        iat: now,
        exp: now + LIFETIME_S,
      },
    )}`;
    const key = await crypto.subtle.importKey("jwk", jwk, ALGORITHM, false, [
      "sign",
    ]);
    const signature = await crypto.subtle.sign(
      SIGNATURE,
      key,
      new TextEncoder().encode(input),
    );
    return `${input}.${base64url(new Uint8Array(signature))}`;
  },
});
