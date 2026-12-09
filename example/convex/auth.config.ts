import type { AuthConfig } from "convex/server";
import { AUDIENCE, ISSUER, JWKS_PATH } from "./auth";

/**
 * Trusts the tokens `auth.ts` signs. Their public key is served by this
 * deployment (`http.ts`), so pushing needs no key; until `EXAMPLE_AUTH_KEY`
 * is set the key set is empty and every example function refuses its caller.
 */
export default {
  providers: [
    {
      type: "customJwt",
      applicationID: AUDIENCE,
      issuer: ISSUER,
      algorithm: "ES256",
      jwks: `${process.env.CONVEX_SITE_URL}${JWKS_PATH}`,
    },
  ],
} satisfies AuthConfig;
