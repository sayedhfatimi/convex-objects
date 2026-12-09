import { xmlBlocks, xmlText, xmlTexts } from "../../shared/xml.js";
import type { AdapterContext, CorsRule } from "../types.js";
import { okXml, providerError } from "./errors.js";
import { bucketUrl } from "./http.js";
import { send, targetOf } from "./sign.js";

/** The bucket's CORS rules (`GET ?cors`), or `null` when it has none. */
export async function getCors(ctx: AdapterContext): Promise<CorsRule[] | null> {
  const res = await send(ctx, bucketUrl(targetOf(ctx), { cors: "" }), {
    method: "GET",
  });
  if (res.status === 404) {
    const body = await res.text();
    if (xmlText(body, "Code") === "NoSuchCORSConfiguration") return null;
    throw providerError(ctx, res.status, body, res.statusText);
  }
  const body = await okXml(ctx, res);
  return xmlBlocks(body, "CORSRule").map((rule) => ({
    origins: xmlTexts(rule, "AllowedOrigin"),
    methods: xmlTexts(rule, "AllowedMethod"),
    headers: xmlTexts(rule, "AllowedHeader"),
    expose: xmlTexts(rule, "ExposeHeader"),
  }));
}
