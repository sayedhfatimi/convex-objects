import { ObjectsError } from "../../shared/types.js";

/**
 * The SSRF guard for URLs the app passes in (`copyToUrl`, `restoreFromUrl`,
 * `createFromUrl`), and only those: https only, and never `localhost`, a
 * loopback, private, link-local, unique-local or unspecified address (or
 * an IPv4-mapped form of one). Redirects are followed by hand, at most 5,
 * each hop checked again. `allowPrivateNetwork` lifts the https and address
 * rules for one call (a self-hosted backup target on the LAN); the scheme
 * must still be http or https and redirects stay capped and checked.
 *
 * URLs the component makes itself skip it: Convex storage upload and
 * serving URLs (which carry `CONVEX_CLOUD_ORIGIN`, often http or private on
 * a self-hosted backend) and presigned store URLs. Host names aren't
 * resolved here (the runtime gives no DNS lookup), so a public name that
 * resolves to a private address is not caught.
 */

export type UrlPolicy = { allowPrivateNetwork?: boolean };

/** The most redirects a guarded request follows. */
export const MAX_REDIRECTS = 5;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** A refusal naming its rule and the host, never the path or query (they may carry a signature). */
function refuse(rule: string, host?: string): ObjectsError {
  return new ObjectsError(
    "URL_REFUSED",
    `the URL is refused: ${rule}${host === undefined ? "" : ` (host ${host})`}`,
  );
}

/** Why an IPv4 address is refused, or `null`. */
function v4Rule(a: number, b: number): string | null {
  if (a === 127) return "loopback address";
  if (a === 0) return "unspecified address";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
    return "private address";
  if (a === 169 && b === 254) return "link-local address";
  return null;
}

/**
 * An IPv6 literal (no brackets) as eight 16-bit groups, or `null`. The URL
 * parser has already serialized it in hex (`::ffff:7f00:1`, never dotted).
 */
function hextets(ip: string): number[] | null {
  const [head = "", rest, extra] = ip.split("::");
  if (extra !== undefined) return null;
  const parse = (s: string) =>
    s === "" ? [] : s.split(":").map((g) => Number.parseInt(g, 16));
  const left = parse(head);
  const right = rest === undefined ? [] : parse(rest);
  const fill = 8 - left.length - right.length;
  if (fill < 0 || (rest === undefined && fill !== 0)) return null;
  const groups = [...left, ...new Array<number>(fill).fill(0), ...right];
  return groups.some((g) => Number.isNaN(g)) ? null : groups;
}

/** Why an IPv6 address is refused, or `null`. */
function v6Rule(ip: string): string | null {
  const h = hextets(ip);
  if (h === null) return "not a URL";
  const [h0 = 0, , , , , h5 = 0, h6 = 0, h7 = 0] = h;
  const zeros = (n: number) => h.slice(0, n).every((g) => g === 0);
  if (zeros(8)) return "unspecified address";
  if (zeros(7) && h7 === 1) return "loopback address";
  if ((h0 & 0xffc0) === 0xfe80) return "link-local address";
  if ((h0 & 0xfe00) === 0xfc00) return "unique local address";
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d).
  if (zeros(5) && (h5 === 0xffff || h5 === 0)) {
    return (
      v4Rule(h6 >> 8, h6 & 0xff) ??
      (h5 === 0 && h6 === 0 ? "unspecified address" : null)
    );
  }
  return null;
}

/**
 * The URL, parsed, if the guard lets it through; throws `URL_REFUSED`
 * naming the rule otherwise.
 */
export function checkUrl(url: string | URL, policy: UrlPolicy): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw refuse("not a URL");
  }
  const open = policy.allowPrivateNetwork === true;
  if (open) {
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw refuse("http or https only");
    }
    return parsed;
  }
  if (parsed.protocol !== "https:") throw refuse("https only", parsed.host);
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw refuse("localhost", parsed.host);
  }
  let rule: string | null = null;
  if (host.startsWith("[") && host.endsWith("]")) {
    rule = v6Rule(host.slice(1, -1));
  } else {
    // The URL parser has already turned every IPv4 spelling into a.b.c.d.
    const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
    if (v4) rule = v4Rule(Number(v4[1]), Number(v4[2]));
  }
  if (rule !== null) throw refuse(rule, parsed.host);
  return parsed;
}

/**
 * `fetch` for an app-passed URL: each hop checked (`checkUrl`), redirects
 * followed by hand (`redirect: "manual"`, at most `MAX_REDIRECTS`). `init`
 * is called for every hop, so a streamed body is opened afresh for each.
 * A network failure throws, for the caller to scrub of the URL.
 */
export async function guardedFetch(
  url: string,
  init: (url: URL) => RequestInit | Promise<RequestInit>,
  policy: UrlPolicy,
): Promise<Response> {
  let current = checkUrl(url, policy);
  for (let hop = 0; ; hop++) {
    const res = await fetch(current.href, {
      ...(await init(current)),
      redirect: "manual",
    });
    if (!REDIRECTS.has(res.status)) return res;
    await res.body?.cancel();
    const location = res.headers.get("location");
    if (location === null) throw refuse("a redirect without a location");
    if (hop + 1 > MAX_REDIRECTS) {
      throw refuse(`too many redirects (more than ${MAX_REDIRECTS})`);
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw refuse("not a URL");
    }
    current = checkUrl(next, policy);
  }
}
