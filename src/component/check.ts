import { v } from "convex/values";
import { filesOf } from "../providers/presets.js";
import type { AdapterContext, CorsRule } from "../providers/types.js";
import type {
  CheckName,
  CheckReport,
  CheckResult,
  S3Credentials,
} from "../shared/types.js";
import { vCheckReport, vRuntimeConfig } from "../shared/validators.js";
import { action } from "./_generated/server.js";
import { type NamedStore, storeOf } from "./config.js";
import { scrubError, secretsOf } from "./credentials.js";
import { adapterContext, isUnmeasured } from "./verify.js";

/**
 * The read-only bucket check (spec: Bucket check). It reports what is wrong
 * with a store's setup and never changes anything: no CORS rule, no bucket
 * setting. The only write is its own probe object, under
 * `keyPrefix + ".convex-objects-check/" + random`, which is never registered
 * and is always deleted, even when the check fails half way.
 */

/** Clock skew above this fails the check; S3 itself refuses requests 15 minutes off. */
export const MAX_SKEW_MS = 5 * 60_000;

/** The credentials check on an app store: the app's own storage takes none. */
const APP_NO_CREDENTIALS = "not needed: the app's Convex file storage";

/** The fix when an app store's functions can't be reached. */
const APP_UNREACHABLE_FIX =
  "Check that the appStorage option passes the functions appStorageFunctions() mounts, and that the module mounting them is deployed";

/** A check that doesn't apply to Convex file storage, the component's or the app's. */
const NOT_APPLICABLE = "not applicable: Convex file storage";

/** The CORS headers a browser PUT needs the bucket to allow. */
export function corsHeadersNeeded(
  store: { cacheControl?: string },
  caps: { conditionalPut: boolean },
): string[] {
  return [
    "content-type",
    ...(store.cacheControl === undefined ? [] : ["cache-control"]),
    ...(caps.conditionalPut ? ["if-none-match"] : []),
  ];
}

/** A rule value against a request value: case-insensitive, `*` stands for any text (S3 allows one). */
function wild(pattern: string, value: string): boolean {
  const re = pattern
    .toLowerCase()
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${re}$`).test(value.toLowerCase());
}

/**
 * Whether the rules let `origin` PUT with `needed` headers (and read the
 * `ETag` the multipart parts return) and GET. `problems` says what is wrong
 * and `fixes` what to change in the bucket's CORS configuration.
 */
export function corsProblems(
  rules: CorsRule[],
  origin: string,
  needed: string[],
): { problems: string[]; fixes: string[] } {
  const problems: string[] = [];
  const fixes: string[] = [];
  const forOrigin = rules.filter((r) => r.origins.some((o) => wild(o, origin)));
  if (forOrigin.length === 0) {
    problems.push(`${origin} is not in any rule's AllowedOrigins`);
    fixes.push(`add ${origin} to AllowedOrigins`);
    return { problems, fixes };
  }
  const allows = (r: CorsRule, method: string) =>
    r.methods.some((m) => m.toUpperCase() === method);
  const missingOf = (r: CorsRule) =>
    needed.filter((h) => !r.headers.some((p) => wild(p, h)));

  const puts = forOrigin.filter((r) => allows(r, "PUT"));
  if (puts.length === 0) {
    problems.push(`no rule for ${origin} allows PUT`);
    fixes.push(`add PUT to AllowedMethods for ${origin}`);
  } else {
    const whole = puts.find((r) => missingOf(r).length === 0);
    if (whole === undefined) {
      const best = puts.reduce((a, b) =>
        missingOf(b).length < missingOf(a).length ? b : a,
      );
      const missing = missingOf(best);
      problems.push(
        `a PUT from ${origin} is refused: AllowedHeaders lacks ${missing.join(", ")}`,
      );
      fixes.push(`add ${missing.join(", ")} to AllowedHeaders`);
    } else if (
      // ExposeHeaders takes no wildcards: an entry is a header name.
      !whole.expose.some((h) => h === "*" || h.toLowerCase() === "etag")
    ) {
      problems.push(
        `the rule for ${origin} does not expose ETag, which multipart uploads read from each part's reply`,
      );
      fixes.push(`set ExposeHeaders: ETag on the rule for ${origin}`);
    }
  }
  if (!forOrigin.some((r) => allows(r, "GET"))) {
    problems.push(`no rule for ${origin} allows GET`);
    fixes.push(`add GET to AllowedMethods for ${origin}`);
  }
  return { problems, fixes };
}

/** A CORS policy as R2's dashboard takes it (JSON), allowing what the check looks for. */
function r2CorsPolicy(origins: string[], needed: string[]): string {
  const list = (xs: string[]) => `[${xs.map((x) => `"${x}"`).join(", ")}]`;
  return `[{ "AllowedOrigins": ${list(origins)}, "AllowedMethods": ["PUT", "GET"], "AllowedHeaders": ${list(needed)}, "ExposeHeaders": ["ETag"] }]`;
}

const CREDENTIAL_REJECTED = new Set([
  "InvalidAccessKeyId",
  "SignatureDoesNotMatch",
  "InvalidToken",
  "ExpiredToken",
  "InvalidSecurity",
]);
const WRONG_PLACE = new Set([
  "AuthorizationHeaderMalformed",
  "PermanentRedirect",
  "IllegalLocationConstraintException",
]);

/**
 * The check itself, over a store and a way to open its adapter context
 * (`open` hands over the credentials it resolved, so their strings are
 * scrubbed from every error). Split from the action so the integration suite
 * can run it against a real provider without a Convex backend.
 */
export async function checkStore(
  store: NamedStore,
  name: string,
  given: string[],
  open: (
    onCredentials: (creds: S3Credentials) => void,
  ) => Promise<AdapterContext>,
): Promise<CheckReport> {
  const { adapter, caps } = store;
  // A browser's Origin never ends in "/": `https://app.example.com/` is
  // that origin.
  const origins = given.map((o) => o.replace(/\/+$/, ""));
  const files = filesOf(store.config);
  // Convex file storage, the component's or the app's: no credentials, no
  // bucket, and a file is named by the storage id its write returns.
  const storageIds = files !== "s3";
  const app = files === "app";
  // An R2 API token scoped to one bucket with object read and write (what
  // the docs prescribe) gets AccessDenied for a bucket that doesn't exist,
  // and for the bucket's CORS rules.
  const r2 = store.config.provider === "r2";
  // Never shown for the app's storage, which has no bucket.
  const bucket = store.config.bucket ?? name;

  const results = new Map<CheckName, CheckResult>();
  const record = (
    checkName: CheckName,
    ok: boolean,
    detail: string,
    fix?: string,
  ) => {
    results.set(checkName, {
      name: checkName,
      ok,
      detail,
      ...(fix === undefined ? {} : { fix }),
    });
  };
  const notRun = (checkName: CheckName, why: string) =>
    record(checkName, false, `not run: ${why}`);

  let secrets: string[] = [];
  /** The provider's clock minus ours at its reply, the largest seen. */
  let skew: number | undefined;
  let timeRefused = false;
  const noteReply = (headers: Headers) => {
    const date = headers.get("date");
    const ms = date === null ? Number.NaN : Date.parse(date);
    if (Number.isNaN(ms)) return;
    const off = ms - Date.now();
    if (skew === undefined || Math.abs(off) > Math.abs(skew)) skew = off;
  };
  const failure = (e: unknown) => {
    const err = scrubError(e, secrets);
    return { text: err.message, code: err.data.providerCode ?? "" };
  };

  let actx: AdapterContext | undefined;
  // `ok` once the adapter context exists; the rest of the check needs it.
  let blocked: string | undefined;
  try {
    actx = await open((c) => {
      secrets = secretsOf(c);
    });
    actx.onReply = noteReply;
  } catch (e) {
    const { text } = failure(e);
    if (storageIds) {
      // No credentials to blame: the storage itself (for the app's, its
      // functions) could not be reached.
      record(
        "credentials",
        true,
        app ? APP_NO_CREDENTIALS : "not needed: Convex file storage",
      );
      record("bucket", false, text, app ? APP_UNREACHABLE_FIX : undefined);
      blocked = app
        ? "the app's Convex file storage could not be reached"
        : "Convex file storage could not be reached";
    } else {
      record(
        "credentials",
        false,
        text,
        "Make the app's credentials function return this store's access key id and secret, and fix the store's bucket, endpoint and region",
      );
      blocked = "no usable credentials";
      notRun("bucket", blocked);
    }
  }

  // Credentials accepted and bucket reachable: a one-key listing.
  let canProbe = actx !== undefined;
  if (actx !== undefined) {
    if (!caps.list) {
      record(
        "credentials",
        true,
        storageIds
          ? "not needed: Convex file storage"
          : "resolved; the write below proves them",
      );
      record(
        "bucket",
        true,
        "listing is not available on this store; the write below proves it is reachable",
      );
    } else {
      try {
        await adapter.list(actx, store.config.keyPrefix, { limit: 1 });
        if (app) {
          record("credentials", true, APP_NO_CREDENTIALS);
          record("bucket", true, "the app's Convex file storage is reachable");
        } else {
          record("credentials", true, "accepted by the provider");
          record("bucket", true, `bucket "${bucket}" is reachable`);
        }
      } catch (e) {
        const { text, code } = failure(e);
        canProbe = false;
        if (app) {
          record("credentials", true, APP_NO_CREDENTIALS);
          record("bucket", false, text, APP_UNREACHABLE_FIX);
          blocked = "the app's Convex file storage could not be listed";
        } else if (code === "RequestTimeTooSkewed") {
          timeRefused = true;
          record(
            "credentials",
            false,
            "not verified: the provider refused the request over clock skew",
          );
          notRun("bucket", "the provider refused the request over clock skew");
          blocked = "the provider refused the request over clock skew";
        } else if (CREDENTIAL_REJECTED.has(code)) {
          record(
            "credentials",
            false,
            text,
            "The provider rejected the access key: check the key id and secret the app's credentials function returns, that the key is not revoked or expired, and the store's endpoint",
          );
          notRun("bucket", "the credentials were rejected");
          blocked = "the credentials were rejected";
        } else if (code === "NoSuchBucket") {
          record(
            "credentials",
            true,
            "not verified: the provider may answer NoSuchBucket before it checks the key",
          );
          record(
            "bucket",
            false,
            `bucket "${bucket}" does not exist (NoSuchBucket)`,
            `Create the bucket "${bucket}" in the provider's dashboard, or correct the store's bucket, endpoint or region to match an existing one`,
          );
          blocked = `bucket "${bucket}" does not exist`;
        } else if (code === "AccessDenied") {
          // The key is known; what it may do is not enough, or the bucket is another account's.
          canProbe = true;
          record("credentials", true, "accepted by the provider");
          record(
            "bucket",
            false,
            `the key may not list bucket "${bucket}" (AccessDenied)`,
            r2
              ? `The bucket may not exist, or the token is not scoped to it: R2 answers AccessDenied for both. Create the bucket "${bucket}" in the Cloudflare dashboard (or correct the store's bucket, and its jurisdiction for an EU or FedRAMP bucket), or give the R2 API token Object Read & Write scoped to bucket "${bucket}"`
              : `In the provider's dashboard or IAM policy, grant this key list access on bucket "${bucket}" (s3:ListBucket), and check the bucket belongs to the account the key is from`,
          );
        } else if (WRONG_PLACE.has(code)) {
          record(
            "credentials",
            true,
            `not verified: the provider may answer ${code} before it checks the key`,
          );
          record(
            "bucket",
            false,
            text,
            `The bucket is not where the store points: set the store's region and endpoint to the ones shown for bucket "${bucket}" in the provider's dashboard`,
          );
          blocked = "the bucket is not at the store's endpoint or region";
        } else {
          record(
            "credentials",
            false,
            "not verified: the provider could not be reached or answered unexpectedly",
          );
          record(
            "bucket",
            false,
            text,
            "Check the store's endpoint, and that the provider is reachable from Convex",
          );
          blocked = "the provider could not be reached";
        }
      }
    }
  }

  // The probe: written, read back and deleted, whatever happens between.
  const reason = blocked ?? "the bucket could not be listed";
  if (!canProbe || actx === undefined) {
    for (const n of ["write", "read", "delete"] as const) notRun(n, reason);
  } else {
    const id = crypto.randomUUID();
    const key = `${store.config.keyPrefix}.convex-objects-check/${id}`;
    const payload = new TextEncoder().encode(`convex-objects check ${id}`);
    // Convex file storage names a file by the id the write returns.
    let handle: string | undefined = storageIds ? undefined : key;
    /** Where the probe is, and how to delete it by hand. */
    const probeName = (h: string) =>
      storageIds ? `the probe file ${h}` : `the probe object "${h}"`;
    const deleteByHand = (h: string) =>
      !storageIds
        ? `Delete "${h}" in the provider's dashboard`
        : app
          ? `Delete the file ${h} from the app's file storage in the Convex dashboard (Files)`
          : `Delete the file ${h} from the component's file storage in the Convex dashboard (Files, with the component selected)`;
    let written = false;
    try {
      try {
        const put = await adapter.put(actx, key, payload, {
          contentType: "text/plain",
          contentLength: payload.length,
        });
        if (storageIds) handle = put.etag;
        written = true;
        record("write", true, "wrote the probe object");
      } catch (e) {
        const { text, code } = failure(e);
        if (code === "RequestTimeTooSkewed") timeRefused = true;
        record(
          "write",
          false,
          text,
          code === "AccessDenied"
            ? `Grant this key write access on bucket "${bucket}" (s3:PutObject) under "${store.config.keyPrefix}"`
            : undefined,
        );
      }
      if (!written || handle === undefined) {
        notRun("read", "the probe object was not written");
      } else {
        try {
          const res = await adapter.get(actx, handle);
          const back = new Uint8Array(await res.arrayBuffer());
          const same =
            back.length === payload.length &&
            back.every((b, i) => b === payload[i]);
          record(
            "read",
            same,
            same
              ? "read the probe object back"
              : "the probe object read back with other bytes than were written",
            same
              ? undefined
              : "Check for a proxy or CDN in front of the endpoint that rewrites bodies",
          );
        } catch (e) {
          const { text, code } = failure(e);
          record(
            "read",
            false,
            text,
            code === "AccessDenied"
              ? `Grant this key read access on bucket "${bucket}" (s3:GetObject)`
              : undefined,
          );
        }
      }
    } finally {
      // Even when the write failed it may have landed: try to delete.
      if (handle === undefined) {
        notRun("delete", "the probe object was not written");
      } else {
        try {
          await adapter.delete(actx, handle);
          let left = false;
          try {
            left = (await adapter.head(actx, handle)) !== null;
          } catch (e) {
            // A HEAD that answered but couldn't be measured found something
            // there; any other failure (no read access) leaves the delete's
            // own answer.
            left = isUnmeasured(e);
          }
          record(
            "delete",
            !left,
            left
              ? "the provider accepted the delete but the probe object is still there"
              : written
                ? "deleted the probe object"
                : "the write failed, and cleaning up after it succeeded",
            left
              ? storageIds
                ? deleteByHand(handle)
                : `${deleteByHand(handle)}, and check the bucket's Object Lock and versioning rules allow deleting`
              : undefined,
          );
        } catch (e) {
          const { text, code } = failure(e);
          record(
            "delete",
            false,
            `${text}; ${probeName(handle)} may remain`,
            code === "AccessDenied" && !storageIds
              ? `Grant this key delete access on bucket "${bucket}" (s3:DeleteObject), and delete "${key}" in the provider's dashboard`
              : deleteByHand(handle),
          );
        }
      }
    }
  }

  // The provider's clock, from the `Date` of its replies.
  const where =
    "This cannot be fixed in the bucket: it is the provider's clock or this deployment's. A self-hosted provider needs its clock synced (NTP)";
  if (timeRefused) {
    record(
      "clock",
      false,
      "the provider refused a request over clock skew (RequestTimeTooSkewed)",
      where,
    );
  } else if (skew === undefined) {
    record(
      "clock",
      true,
      storageIds
        ? NOT_APPLICABLE
        : "not measured: the provider sent no Date header",
    );
  } else {
    const seconds = Math.round(skew / 1000);
    const minutes = Math.abs(seconds) / 60;
    const direction = seconds >= 0 ? "ahead of" : "behind";
    const bad = Math.abs(skew) > MAX_SKEW_MS;
    record(
      "clock",
      !bad,
      bad
        ? `the provider's clock is ${minutes.toFixed(1)} minutes ${direction} this deployment's (the limit is 5)`
        : `the provider's clock is within ${Math.max(1, Math.abs(seconds))} s of this deployment's`,
      bad ? where : undefined,
    );
  }

  // CORS, where the provider lets the API read it.
  const needed = corsHeadersNeeded(store.config, caps);
  // An upload's own Content-Disposition is signed into its link: not every
  // store's uploads set one, so it is a hint, not a requirement.
  const disposition = caps.storedHeaders
    ? "; if uploads to this store set contentDisposition, allow content-disposition too"
    : "";
  const wanted = `PUT and GET from each app origin, with AllowedHeaders ${needed.join(", ")} and ExposeHeaders: ETag${disposition}`;
  if (storageIds) {
    // Convex serves its upload and file URLs itself: no CORS rule to set.
    record("cors", true, NOT_APPLICABLE);
  } else if (!caps.corsReadable) {
    record(
      "cors",
      true,
      "not readable through this provider's API; check it in its dashboard",
      `In the provider's dashboard, allow ${wanted}`,
    );
  } else if (actx === undefined) {
    notRun("cors", "no usable credentials");
  } else if (origins.length === 0) {
    record("cors", true, "no origins given, so nothing was checked");
  } else {
    try {
      const rules = await adapter.getCors(actx);
      if (rules === null || rules.length === 0) {
        record(
          "cors",
          false,
          "the bucket has no CORS rules, so browsers cannot upload to it",
          `In the provider's dashboard, add a CORS rule allowing ${wanted} for ${origins.join(", ")}`,
        );
      } else {
        const problems: string[] = [];
        const fixes: string[] = [];
        for (const origin of origins) {
          const found = corsProblems(rules, origin, needed);
          problems.push(...found.problems);
          fixes.push(...found.fixes);
        }
        record(
          "cors",
          problems.length === 0,
          problems.length === 0
            ? `${origins.length} origin${origins.length === 1 ? "" : "s"} may PUT and GET with ${needed.join(", ")}, and ETag is exposed`
            : problems.join("; "),
          problems.length === 0
            ? undefined
            : `In the bucket's CORS configuration: ${[...new Set(fixes)].join("; ")}${disposition}`,
        );
      }
    } catch (e) {
      const { text, code } = failure(e);
      if (r2 && code === "AccessDenied") {
        // Only an R2 admin token reads CORS rules; the documented object
        // token can't, so this is the dashboard's to show, as on B2.
        record(
          "cors",
          true,
          "not readable with this key (an R2 token with object read and write can't read CORS rules); check them in the Cloudflare dashboard",
          `In the Cloudflare dashboard, R2 → your bucket → Settings → CORS policy, add a policy such as ${r2CorsPolicy(origins, needed)}. It must allow ${wanted}`,
        );
      } else {
        record(
          "cors",
          false,
          text,
          code === "AccessDenied"
            ? `Grant this key permission to read the bucket's CORS configuration (s3:GetBucketCORS), or check the rules in the provider's dashboard: ${wanted}`
            : undefined,
        );
      }
    }
  }

  const checks = (
    [
      "credentials",
      "bucket",
      "write",
      "read",
      "delete",
      "clock",
      "cors",
    ] as const
  ).map((n) => results.get(n) ?? { name: n, ok: false, detail: "not run" });
  return { store: name, ok: checks.every((c) => c.ok), checks };
}

export const run = action({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    tenant: v.optional(v.string()),
    origins: v.array(v.string()),
  },
  returns: vCheckReport,
  handler: async (
    ctx,
    { config, store: name, tenant, origins },
  ): Promise<CheckReport> => {
    const store = storeOf(config, name);
    return await checkStore(store, name, origins, (onCredentials) =>
      adapterContext(
        ctx,
        {
          store: name,
          storeConfig: store.config,
          credentialsHandle: config.credentialsHandle,
          ...(tenant === undefined ? {} : { tenant }),
        },
        "check",
        onCredentials,
      ),
    );
  },
});
