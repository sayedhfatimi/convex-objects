import type { FunctionHandle } from "convex/server";
import { ConvexError } from "convex/values";
import { filesOf } from "../providers/presets.js";
import { scrub } from "../shared/scrub.js";
import {
  type CredentialPurpose,
  ObjectsError,
  type ObjectsErrorData,
  type RuntimeConfig,
  type S3Credentials,
} from "../shared/types.js";
import type { ActionCtx, QueryCtx } from "./_generated/server.js";

// Convex types `runQuery` differently in an action; the call is the same.
type RunQueryCtx = Pick<QueryCtx, "runQuery"> | Pick<ActionCtx, "runQuery">;

/** The only error text a failing credentials callback ever leaves behind. */
export const CREDENTIALS_FAILED = "credentials callback failed";

const isText = (x: unknown): x is string => typeof x === "string" && x !== "";
const isOptionalText = (x: unknown) => x === undefined || typeof x === "string";

function isS3Credentials(x: unknown): x is S3Credentials {
  if (typeof x !== "object" || x === null) return false;
  const c = x as Record<string, unknown>;
  return (
    isText(c.accessKeyId) &&
    isText(c.secretAccessKey) &&
    isOptionalText(c.sessionToken) &&
    isOptionalText(c.endpoint) &&
    isOptionalText(c.bucket) &&
    isOptionalText(c.region)
  );
}

/**
 * The app's credentials for one call, from its `credentials` query handle
 * (callable from queries, mutations and actions alike). Used for that call and
 * never stored. Whatever the callback throws is dropped: its message may carry
 * a secret, so `CREDENTIALS` with our own text is all that escapes. A store
 * on Convex storage (the component's or the app's) needs no credentials and
 * gets `null` without a call.
 */
export async function forStore(
  ctx: RunQueryCtx,
  config: Pick<RuntimeConfig, "credentialsHandle" | "stores">,
  store: string,
  tenant: string | undefined,
  purpose: CredentialPurpose,
): Promise<S3Credentials | null> {
  const declared = config.stores[store];
  if (!declared)
    throw new ObjectsError("NOT_FOUND", `unknown store "${store}"`);
  if (filesOf(declared) !== "s3") return null;
  let result: unknown;
  try {
    result = await (ctx as Pick<QueryCtx, "runQuery">).runQuery(
      config.credentialsHandle as FunctionHandle<"query">,
      { store, tenant: tenant ?? null, purpose },
    );
  } catch {
    throw new ObjectsError("CREDENTIALS", CREDENTIALS_FAILED);
  }
  if (result === null) return null;
  if (!isS3Credentials(result)) {
    throw new ObjectsError(
      "CREDENTIALS",
      `credentials callback returned no usable credentials for store "${store}"`,
    );
  }
  return result;
}

/** As `forStore`, for a store that must have credentials: `null` is `CREDENTIALS`. */
export async function requireForStore(
  ...args: Parameters<typeof forStore>
): Promise<S3Credentials> {
  const creds = await forStore(...args);
  if (creds === null) {
    throw new ObjectsError(
      "CREDENTIALS",
      `credentials callback returned none for store "${args[2]}"`,
    );
  }
  return creds;
}

/** Every credential string a provider or a callback might echo back. */
export function secretsOf(creds: S3Credentials | null): string[] {
  if (creds === null) return [];
  return [creds.accessKeyId, creds.secretAccessKey, creds.sessionToken].filter(
    (s): s is string => typeof s === "string" && s !== "",
  );
}

/**
 * Any error as an `ObjectsError` whose text is scrubbed of `secrets`, fit to
 * store or rethrow. An `ObjectsError` (or its data across a function call)
 * keeps its code and provider details; anything else becomes `PROVIDER`.
 */
export function scrubError(e: unknown, secrets: string[]): ObjectsError {
  const data =
    e instanceof ConvexError &&
    typeof e.data === "object" &&
    e.data !== null &&
    "code" in e.data
      ? (e.data as ObjectsErrorData)
      : null;
  if (data === null) {
    const text = e instanceof Error ? e.message : String(e);
    return new ObjectsError("PROVIDER", scrub(text, secrets));
  }
  return new ObjectsError(
    data.code,
    scrub(data.message, secrets),
    data.capability,
    {
      ...(data.providerCode === undefined
        ? {}
        : { providerCode: scrub(data.providerCode, secrets) }),
      ...(data.status === undefined ? {} : { status: data.status }),
    },
  );
}
