import { scrub } from "../../shared/scrub.js";
import { ObjectsError } from "../../shared/types.js";

/**
 * The SSRF guard for URLs the app passes in (`copyToUrl`, `restoreFromUrl`,
 * `createFromUrl`), and only those: https only, and never `localhost`, a
 * loopback, private, shared (CGNAT), link-local, unique-local,
 * documentation, benchmarking, multicast, reserved or unspecified address,
 * nor one inside an IPv6 address (mapped, NAT64, 6to4, Teredo). GET
 * redirects are followed by hand, at most 5, each hop checked again; an
 * upload's never are. `allowPrivateNetwork` lifts the https and address
 * rules for one call (a self-hosted backup target on the LAN); the scheme
 * must still be http or https and redirects stay capped and checked.
 *
 * The Convex runtime's `redirect: "manual"` hands back the real 3xx with
 * its `Location` (status 302, type `basic`; not a browser's opaque status
 * 0): the self-hosted backend probe (`example/convex/backendProbes.ts`,
 * run in CI) checks it, and that a GET follows and an upload refuses.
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

/**
 * Why an IPv4 address is refused, or `null`: every special-purpose range
 * a request could reach something other than the public internet through
 * (RFC 6890 and its successors).
 */
function v4Rule(a: number, b: number, c: number, d: number): string | null {
  if (a === 0) return "unspecified address";
  if (a === 127) return "loopback address";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
    return "private address";
  if (a === 100 && b >= 64 && b <= 127) return "shared address (CGNAT)";
  if (a === 169 && b === 254) return "link-local address";
  if (a === 192 && b === 0 && c === 0) return "special-purpose address";
  if (
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  )
    return "documentation address";
  if (a === 198 && (b === 18 || b === 19)) return "benchmarking address";
  if (a >= 224 && a <= 239) return "multicast address";
  if (a === 255 && b === 255 && c === 255 && d === 255)
    return "broadcast address";
  if (a >= 240) return "reserved address";
  return null;
}

/** `v4Rule` of the IPv4 address in two 16-bit groups. */
const embedded = (hi: number, lo: number) =>
  v4Rule(hi >> 8, hi & 0xff, lo >> 8, lo & 0xff);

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

/**
 * Why an IPv6 address is refused, or `null`. An IPv4 address carried
 * inside one (mapped, compatible, NAT64, 6to4, Teredo) is unwrapped and
 * checked by the IPv4 rules.
 */
function v6Rule(ip: string): string | null {
  const h = hextets(ip);
  if (h === null) return "not a URL";
  const [h0 = 0, h1 = 0, h2 = 0, , , h5 = 0, h6 = 0, h7 = 0] = h;
  const zeros = (n: number, from = 0) => h.slice(from, n).every((g) => g === 0);
  if (zeros(8)) return "unspecified address";
  if (zeros(7) && h7 === 1) return "loopback address";
  if ((h0 & 0xffc0) === 0xfe80) return "link-local address";
  if ((h0 & 0xfe00) === 0xfc00) return "unique local address";
  if ((h0 & 0xff00) === 0xff00) return "multicast address";
  if (h0 === 0x2001 && h1 === 0x0db8) return "documentation address";
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96).
  if (zeros(5) && (h5 === 0xffff || h5 === 0)) return embedded(h6, h7);
  // NAT64: the local-use 64:ff9b:1::/48 is a network's own (RFC 8215),
  // refused whole; in the well-known 64:ff9b::/96 the IPv4 address is checked.
  if (h0 === 0x64 && h1 === 0xff9b && h2 === 1) {
    return "local-use NAT64 address";
  }
  if (h0 === 0x64 && h1 === 0xff9b && zeros(6, 2)) return embedded(h6, h7);
  // 6to4: 2002::/16, the IPv4 address in bits 16-48.
  if (h0 === 0x2002) return embedded(h1, h2);
  // Teredo: 2001::/32, the client's IPv4 address inverted in the last 32 bits.
  if (h0 === 0x2001 && h1 === 0) return embedded(h6 ^ 0xffff, h7 ^ 0xffff);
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
    if (v4) {
      rule = v4Rule(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]));
    }
  }
  if (rule !== null) throw refuse(rule, parsed.host);
  return parsed;
}

/** A query value that is a secret whatever its length. */
const SECRET_NAME = /credential|signature|token/i;

/**
 * The strings a URL may leak into an error: its href, origin and path,
 * query, and its query values that may be secret: any credential,
 * signature or token (`X-Amz-Credential`, `X-Amz-Signature`,
 * `X-Amz-Security-Token`, `token`), and any of 8 characters or more.
 * Shorter values (`host`, `3600`) are no secret, and scrubbing them would
 * mangle unrelated text.
 */
export function hopSecrets(url: URL | string): string[] {
  const secrets = [String(url)];
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return secrets;
  }
  secrets.push(parsed.href, parsed.origin + parsed.pathname);
  if (parsed.search !== "") secrets.push(parsed.search, parsed.search.slice(1));
  for (const [name, value] of parsed.searchParams) {
    if (value.length >= 8 || SECRET_NAME.test(name)) secrets.push(value);
  }
  return secrets;
}

/** `scheme://host` of a URL: all an error may name of it. */
export const whereOf = (url: URL) => `${url.protocol}//${url.host}`;

/**
 * `fetch` for an app-passed URL, each hop checked (`checkUrl`). A GET
 * (`follow`) follows redirects by hand (`redirect: "manual"`, at most
 * `MAX_REDIRECTS`), cancelling each redirect's body; an upload never does
 * (a 3xx fails it): a signed upload link has no business redirecting, and
 * a stream can't be sent twice. `init` gives each hop its request (no hop
 * gets headers the caller didn't put there). A network failure throws
 * `PROVIDER` naming only the hop's scheme and host, its text scrubbed of
 * every hop's URL, path and query values. Returns the response with
 * those strings, for the caller to scrub later errors (reading the body)
 * against the final hop's URL too.
 */
export async function guardedFetch(
  url: string,
  init: (url: URL) => RequestInit | Promise<RequestInit>,
  policy: UrlPolicy,
  o: { method: string; follow: boolean },
): Promise<{ response: Response; secrets: string[] }> {
  const secrets = hopSecrets(url);
  let current = checkUrl(url, policy);
  for (let hop = 0; ; hop++) {
    secrets.push(...hopSecrets(current));
    let res: Response;
    try {
      res = await fetch(current.href, {
        ...(await init(current)),
        redirect: "manual",
      });
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      throw new ObjectsError(
        "PROVIDER",
        `the URL (${whereOf(current)}) could not be reached on ${o.method}: ${scrub(why, secrets)}`,
      );
    }
    if (!REDIRECTS.has(res.status)) return { response: res, secrets };
    await res.body?.cancel();
    if (!o.follow) {
      throw new ObjectsError(
        "PROVIDER",
        "the destination redirected; upload links must not redirect",
        undefined,
        { status: res.status },
      );
    }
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
    secrets.push(...hopSecrets(next));
    current = checkUrl(next, policy);
  }
}
