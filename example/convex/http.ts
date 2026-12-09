import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { authKey, JWKS_PATH, KID, publicJwk } from "./auth";

const http = httpRouter();

/** The public key of the example's anonymous sign-in (`auth.ts`), for `auth.config.ts`. */
http.route({
  path: JWKS_PATH,
  method: "GET",
  handler: httpAction(async () => {
    const key = authKey();
    const keys =
      key === null
        ? []
        : [{ ...publicJwk(key), kid: KID, alg: "ES256", use: "sig" }];
    return Response.json(
      { keys },
      { headers: { "cache-control": "public, max-age=60" } },
    );
  }),
});

export default http;
