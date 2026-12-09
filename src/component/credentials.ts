import type { FunctionHandle } from "convex/server";
import { adapterKindOf } from "../providers/presets.js";
import {
  type CredentialPurpose,
  ObjectsError,
  type RuntimeConfig,
  type S3Credentials,
} from "../shared/types.js";
import type { QueryCtx } from "./_generated/server.js";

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
 * a secret, so `CREDENTIALS` with our own text is all that escapes. A Convex
 * store needs no credentials and gets `null` without a call.
 */
export async function forStore(
  ctx: Pick<QueryCtx, "runQuery">,
  config: Pick<RuntimeConfig, "credentialsHandle" | "stores">,
  store: string,
  tenant: string | undefined,
  purpose: CredentialPurpose,
): Promise<S3Credentials | null> {
  const declared = config.stores[store];
  if (!declared)
    throw new ObjectsError("NOT_FOUND", `unknown store "${store}"`);
  if (adapterKindOf(declared) === "convex") return null;
  let result: unknown;
  try {
    result = await ctx.runQuery(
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
