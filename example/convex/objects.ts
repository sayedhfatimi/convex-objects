import {
  credentialsArgs,
  envCredentials,
  Objects,
  type StoreInput,
} from "../../src/client/index.js";
import { components, internal } from "./_generated/api";
import { internalQuery } from "./_generated/server";
import { FILE_NAME_PROVIDERS } from "./fileNames";

const env = process.env;

/**
 * Shared by the S3 stores: files from 16 MiB go multipart in 8 MiB parts, so
 * the example page shows both upload paths without huge files.
 */
const s3Common = {
  maxSize: "5 GB",
  multipartThreshold: "16 MiB",
  partSize: "8 MiB",
} as const;

/**
 * `convex` is the component's own file storage and `app` this app's own file
 * storage (`appStorage.ts`), both always declared. `local` (the
 * MinIO container `scripts/probes-up.sh` starts, whose env lines it prints),
 * `maxio`, `s3`, `r2` and `b2` are declared only when their env vars are
 * set. Credentials are never here: the
 * `credentials` query below reads them per call.
 */
const stores: Record<string, StoreInput> = {
  ...(env.LOCAL_S3_ENDPOINT && env.LOCAL_S3_BUCKET
    ? {
        local: {
          provider: "minio",
          endpoint: env.LOCAL_S3_ENDPOINT,
          bucket: env.LOCAL_S3_BUCKET,
          ...s3Common,
        },
      }
    : {}),
  convex: { provider: "convex", maxSize: "100 MB" },
  app: { provider: "app", maxSize: "100 MB" },
  ...(env.MAXIO_ENDPOINT && env.MAXIO_BUCKET
    ? {
        maxio: {
          provider: "maxio",
          endpoint: env.MAXIO_ENDPOINT,
          bucket: env.MAXIO_BUCKET,
          ...s3Common,
        },
      }
    : {}),
  ...(env.S3_BUCKET && env.S3_REGION
    ? {
        s3: {
          provider: "s3",
          bucket: env.S3_BUCKET,
          region: env.S3_REGION,
          ...s3Common,
        },
      }
    : {}),
  ...(env.R2_BUCKET && env.R2_ACCOUNT_ID
    ? {
        r2: {
          provider: "r2",
          bucket: env.R2_BUCKET,
          accountId: env.R2_ACCOUNT_ID,
          ...s3Common,
        },
      }
    : {}),
  ...(env.B2_BUCKET && env.B2_REGION
    ? {
        b2: {
          provider: "b2",
          bucket: env.B2_BUCKET,
          region: env.B2_REGION,
          ...s3Common,
        },
      }
    : {}),
};

/** The stores this deployment declares, in declaration order. */
export const storeNames: string[] = Object.keys(stores);

/** A declared store's provider, or `undefined` for a name not declared. */
export const providerOf = (name: string): string | undefined =>
  stores[name]?.provider;

/** The declared stores whose download links can carry a file name. */
export const fileNameStoreNames: string[] = storeNames.filter((name) =>
  FILE_NAME_PROVIDERS.has(stores[name]?.provider ?? ""),
);

export const objects = new Objects(components.objects, {
  credentials: internal.objects.credentials,
  appStorage: internal.appStorage,
  stores,
});

/**
 * The only place a secret is read. The component calls this per signing and
 * keeps nothing; the `convex` store needs no credentials.
 */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: envCredentials({
    local: {
      accessKeyId: "LOCAL_S3_ACCESS_KEY",
      secretAccessKey: "LOCAL_S3_SECRET_KEY",
    },
    maxio: {
      accessKeyId: "MAXIO_ACCESS_KEY",
      secretAccessKey: "MAXIO_SECRET_KEY",
    },
    s3: {
      accessKeyId: "S3_ACCESS_KEY_ID",
      secretAccessKey: "S3_SECRET_ACCESS_KEY",
    },
    r2: {
      accessKeyId: "R2_ACCESS_KEY_ID",
      secretAccessKey: "R2_SECRET_ACCESS_KEY",
    },
    b2: { accessKeyId: "B2_KEY_ID", secretAccessKey: "B2_APPLICATION_KEY" },
  }),
});
