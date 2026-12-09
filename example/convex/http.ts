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

/**
 * A redirect for the runtime probes (`backendProbes.redirects`): GET and PUT
 * answer 302 to a host that never resolves, so the probes see what
 * `redirect: "manual"` hands back, and that a GET follows it and a PUT
 * doesn't.
 */
const redirect = httpAction(
  async () =>
    new Response(null, {
      status: 302,
      headers: { location: "https://x.example/y" },
    }),
);
http.route({ path: "/probes/redirect", method: "GET", handler: redirect });
http.route({ path: "/probes/redirect", method: "PUT", handler: redirect });

export default http;
