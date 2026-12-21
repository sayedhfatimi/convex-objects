/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    check: {
      run: FunctionReference<
        "action",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          origins: Array<string>;
          store: string;
          tenant?: string;
        },
        {
          checks: Array<{
            detail: string;
            fix?: string;
            name:
              | "credentials"
              | "bucket"
              | "write"
              | "read"
              | "delete"
              | "clock"
              | "cors";
            ok: boolean;
          }>;
          ok: boolean;
          store: string;
        },
        Name
      >;
    };
    deletes: {
      forget: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          ref: string | { key: string; store: string; tenant?: string };
        },
        null,
        Name
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          refs: Array<string | { key: string; store: string; tenant?: string }>;
        },
        null,
        Name
      >;
    };
    downloads: {
      publicUrl: FunctionReference<
        "query",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          ref: string | { key: string; store: string; tenant?: string };
        },
        null | string,
        Name
      >;
      url: FunctionReference<
        "query",
        "internal",
        {
          at?: number;
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          disposition?: "inline" | "attachment";
          filename?: string;
          ref: string | { key: string; store: string; tenant?: string };
          ttl?: number;
        },
        null | string,
        Name
      >;
      urls: FunctionReference<
        "query",
        "internal",
        {
          at?: number;
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          disposition?: "inline" | "attachment";
          filename?: string;
          refs: Array<string | { key: string; store: string; tenant?: string }>;
          ttl?: number;
        },
        Array<null | string>,
        Name
      >;
    };
    jobs: {
      adopt: {
        adopt: FunctionReference<
          "mutation",
          "internal",
          {
            config: {
              credentialsHandle: string;
              hash: string;
              onDeletedHandle?: string;
              onUploadedHandle?: string;
              stores: Record<
                string,
                {
                  accept?: Array<string>;
                  accountId?: string;
                  addressing?: "path" | "virtual";
                  appStorage?: {
                    deleteFiles: string;
                    fileMeta: string;
                    filePage: string;
                    fileUrls: string;
                    uploadUrl: string;
                  };
                  bucket?: string;
                  cacheControl?: string;
                  capabilities?: {
                    appKeys?: boolean;
                    batchDelete?: boolean;
                    conditionalPut?: boolean;
                    corsReadable?: boolean;
                    expiringLinks?: boolean;
                    list?: boolean;
                    maxLinkTtl?: number;
                    maxSinglePut?: number;
                    multipart?:
                      | false
                      | {
                          equalParts: boolean;
                          maxPart: number;
                          maxParts: number;
                          minPart: number;
                        };
                    publicUrls?: boolean;
                    responseOverrides?: boolean;
                    serverSideCopy?: boolean;
                    signedContentLength?: boolean;
                    signedContentType?: boolean;
                    storedHeaders?: boolean;
                    uploadPartCopy?: boolean;
                  };
                  endpoint?: string;
                  expireAfter?: number;
                  immutable: boolean;
                  jurisdiction?: "eu" | "fedramp";
                  keyPrefix: string;
                  linkTtl: number;
                  maxSize?: number;
                  multipartThreshold: number;
                  partSize: number;
                  pendingTtl: number;
                  provider:
                    | "s3"
                    | "r2"
                    | "b2"
                    | "minio"
                    | "maxio"
                    | "spaces"
                    | "wasabi"
                    | "railway"
                    | "gcs"
                    | "custom"
                    | "convex"
                    | "app";
                  publicBaseUrl?: string;
                  quota?: {
                    perOwner?: { bytes?: number; count?: number };
                    perTenant?: { bytes?: number; count?: number };
                  };
                  region?: string;
                  streamCopyMax: number;
                  tombstoneRetention: number;
                  uploadTtl: number;
                }
              >;
            };
            mode: "adopt" | "report";
            owner?: string | { handle: string };
            prefix: string;
            store: string;
            tenant?: string;
          },
          string,
          Name
        >;
      };
      copy: {
        copy: FunctionReference<
          "mutation",
          "internal",
          {
            config: {
              credentialsHandle: string;
              hash: string;
              onDeletedHandle?: string;
              onUploadedHandle?: string;
              stores: Record<
                string,
                {
                  accept?: Array<string>;
                  accountId?: string;
                  addressing?: "path" | "virtual";
                  appStorage?: {
                    deleteFiles: string;
                    fileMeta: string;
                    filePage: string;
                    fileUrls: string;
                    uploadUrl: string;
                  };
                  bucket?: string;
                  cacheControl?: string;
                  capabilities?: {
                    appKeys?: boolean;
                    batchDelete?: boolean;
                    conditionalPut?: boolean;
                    corsReadable?: boolean;
                    expiringLinks?: boolean;
                    list?: boolean;
                    maxLinkTtl?: number;
                    maxSinglePut?: number;
                    multipart?:
                      | false
                      | {
                          equalParts: boolean;
                          maxPart: number;
                          maxParts: number;
                          minPart: number;
                        };
                    publicUrls?: boolean;
                    responseOverrides?: boolean;
                    serverSideCopy?: boolean;
                    signedContentLength?: boolean;
                    signedContentType?: boolean;
                    storedHeaders?: boolean;
                    uploadPartCopy?: boolean;
                  };
                  endpoint?: string;
                  expireAfter?: number;
                  immutable: boolean;
                  jurisdiction?: "eu" | "fedramp";
                  keyPrefix: string;
                  linkTtl: number;
                  maxSize?: number;
                  multipartThreshold: number;
                  partSize: number;
                  pendingTtl: number;
                  provider:
                    | "s3"
                    | "r2"
                    | "b2"
                    | "minio"
                    | "maxio"
                    | "spaces"
                    | "wasabi"
                    | "railway"
                    | "gcs"
                    | "custom"
                    | "convex"
                    | "app";
                  publicBaseUrl?: string;
                  quota?: {
                    perOwner?: { bytes?: number; count?: number };
                    perTenant?: { bytes?: number; count?: number };
                  };
                  region?: string;
                  streamCopyMax: number;
                  tombstoneRetention: number;
                  uploadTtl: number;
                }
              >;
            };
            from:
              | string
              | { key: string; store: string; tenant?: string }
              | { prefix: string; store: string; tenant?: string };
            keepSource: boolean;
            owner?: string;
            to: {
              contentType?: string;
              key?: string;
              keyPrefix?: string;
              store: string;
            };
          },
          string,
          Name
        >;
      };
      jobs: {
        items: FunctionReference<
          "query",
          "internal",
          {
            jobId: string;
            paginationOpts: {
              cursor: string | null;
              endCursor?: string | null;
              id?: number;
              maximumBytesRead?: number;
              maximumRowsRead?: number;
              numItems: number;
            };
            status?: "queued" | "running" | "done" | "failed" | "missing";
          },
          {
            continueCursor: string;
            isDone: boolean;
            page: Array<{
              bytesDone: number;
              error?: string;
              id: string;
              key: string;
              objectId?: string;
              status: "queued" | "running" | "done" | "failed" | "missing";
            }>;
            pageStatus?: "SplitRecommended" | "SplitRequired" | null;
            splitCursor?: string | null;
          },
          Name
        >;
        status: FunctionReference<
          "query",
          "internal",
          { jobId: string },
          null | {
            createdAt: number;
            error?: string;
            finishedAt?: number;
            id: string;
            kind:
              | "copy"
              | "move"
              | "copyToUrl"
              | "restore"
              | "createFromUrl"
              | "adopt"
              | "reconcile"
              | "deletePrefix";
            progress: {
              bytes: number;
              failed: number;
              objects: number;
              skipped?: number;
            };
            status: "running" | "done" | "failed";
          },
          Name
        >;
      };
      prefix: {
        deletePrefix: FunctionReference<
          "mutation",
          "internal",
          {
            config: {
              credentialsHandle: string;
              hash: string;
              onDeletedHandle?: string;
              onUploadedHandle?: string;
              stores: Record<
                string,
                {
                  accept?: Array<string>;
                  accountId?: string;
                  addressing?: "path" | "virtual";
                  appStorage?: {
                    deleteFiles: string;
                    fileMeta: string;
                    filePage: string;
                    fileUrls: string;
                    uploadUrl: string;
                  };
                  bucket?: string;
                  cacheControl?: string;
                  capabilities?: {
                    appKeys?: boolean;
                    batchDelete?: boolean;
                    conditionalPut?: boolean;
                    corsReadable?: boolean;
                    expiringLinks?: boolean;
                    list?: boolean;
                    maxLinkTtl?: number;
                    maxSinglePut?: number;
                    multipart?:
                      | false
                      | {
                          equalParts: boolean;
                          maxPart: number;
                          maxParts: number;
                          minPart: number;
                        };
                    publicUrls?: boolean;
                    responseOverrides?: boolean;
                    serverSideCopy?: boolean;
                    signedContentLength?: boolean;
                    signedContentType?: boolean;
                    storedHeaders?: boolean;
                    uploadPartCopy?: boolean;
                  };
                  endpoint?: string;
                  expireAfter?: number;
                  immutable: boolean;
                  jurisdiction?: "eu" | "fedramp";
                  keyPrefix: string;
                  linkTtl: number;
                  maxSize?: number;
                  multipartThreshold: number;
                  partSize: number;
                  pendingTtl: number;
                  provider:
                    | "s3"
                    | "r2"
                    | "b2"
                    | "minio"
                    | "maxio"
                    | "spaces"
                    | "wasabi"
                    | "railway"
                    | "gcs"
                    | "custom"
                    | "convex"
                    | "app";
                  publicBaseUrl?: string;
                  quota?: {
                    perOwner?: { bytes?: number; count?: number };
                    perTenant?: { bytes?: number; count?: number };
                  };
                  region?: string;
                  streamCopyMax: number;
                  tombstoneRetention: number;
                  uploadTtl: number;
                }
              >;
            };
            prefix: string;
            store: string;
            tenant?: string;
          },
          string,
          Name
        >;
      };
      urls: {
        copyToUrl: FunctionReference<
          "action",
          "internal",
          {
            allowPrivateNetwork?: boolean;
            config: {
              credentialsHandle: string;
              hash: string;
              onDeletedHandle?: string;
              onUploadedHandle?: string;
              stores: Record<
                string,
                {
                  accept?: Array<string>;
                  accountId?: string;
                  addressing?: "path" | "virtual";
                  appStorage?: {
                    deleteFiles: string;
                    fileMeta: string;
                    filePage: string;
                    fileUrls: string;
                    uploadUrl: string;
                  };
                  bucket?: string;
                  cacheControl?: string;
                  capabilities?: {
                    appKeys?: boolean;
                    batchDelete?: boolean;
                    conditionalPut?: boolean;
                    corsReadable?: boolean;
                    expiringLinks?: boolean;
                    list?: boolean;
                    maxLinkTtl?: number;
                    maxSinglePut?: number;
                    multipart?:
                      | false
                      | {
                          equalParts: boolean;
                          maxPart: number;
                          maxParts: number;
                          minPart: number;
                        };
                    publicUrls?: boolean;
                    responseOverrides?: boolean;
                    serverSideCopy?: boolean;
                    signedContentLength?: boolean;
                    signedContentType?: boolean;
                    storedHeaders?: boolean;
                    uploadPartCopy?: boolean;
                  };
                  endpoint?: string;
                  expireAfter?: number;
                  immutable: boolean;
                  jurisdiction?: "eu" | "fedramp";
                  keyPrefix: string;
                  linkTtl: number;
                  maxSize?: number;
                  multipartThreshold: number;
                  partSize: number;
                  pendingTtl: number;
                  provider:
                    | "s3"
                    | "r2"
                    | "b2"
                    | "minio"
                    | "maxio"
                    | "spaces"
                    | "wasabi"
                    | "railway"
                    | "gcs"
                    | "custom"
                    | "convex"
                    | "app";
                  publicBaseUrl?: string;
                  quota?: {
                    perOwner?: { bytes?: number; count?: number };
                    perTenant?: { bytes?: number; count?: number };
                  };
                  region?: string;
                  streamCopyMax: number;
                  tombstoneRetention: number;
                  uploadTtl: number;
                }
              >;
            };
            headers?: Record<string, string>;
            ref: string | { key: string; store: string; tenant?: string };
            url: string;
          },
          string,
          Name
        >;
        createFromUrl: FunctionReference<
          "action",
          "internal",
          {
            allowPrivateNetwork?: boolean;
            config: {
              credentialsHandle: string;
              hash: string;
              onDeletedHandle?: string;
              onUploadedHandle?: string;
              stores: Record<
                string,
                {
                  accept?: Array<string>;
                  accountId?: string;
                  addressing?: "path" | "virtual";
                  appStorage?: {
                    deleteFiles: string;
                    fileMeta: string;
                    filePage: string;
                    fileUrls: string;
                    uploadUrl: string;
                  };
                  bucket?: string;
                  cacheControl?: string;
                  capabilities?: {
                    appKeys?: boolean;
                    batchDelete?: boolean;
                    conditionalPut?: boolean;
                    corsReadable?: boolean;
                    expiringLinks?: boolean;
                    list?: boolean;
                    maxLinkTtl?: number;
                    maxSinglePut?: number;
                    multipart?:
                      | false
                      | {
                          equalParts: boolean;
                          maxPart: number;
                          maxParts: number;
                          minPart: number;
                        };
                    publicUrls?: boolean;
                    responseOverrides?: boolean;
                    serverSideCopy?: boolean;
                    signedContentLength?: boolean;
                    signedContentType?: boolean;
                    storedHeaders?: boolean;
                    uploadPartCopy?: boolean;
                  };
                  endpoint?: string;
                  expireAfter?: number;
                  immutable: boolean;
                  jurisdiction?: "eu" | "fedramp";
                  keyPrefix: string;
                  linkTtl: number;
                  maxSize?: number;
                  multipartThreshold: number;
                  partSize: number;
                  pendingTtl: number;
                  provider:
                    | "s3"
                    | "r2"
                    | "b2"
                    | "minio"
                    | "maxio"
                    | "spaces"
                    | "wasabi"
                    | "railway"
                    | "gcs"
                    | "custom"
                    | "convex"
                    | "app";
                  publicBaseUrl?: string;
                  quota?: {
                    perOwner?: { bytes?: number; count?: number };
                    perTenant?: { bytes?: number; count?: number };
                  };
                  region?: string;
                  streamCopyMax: number;
                  tombstoneRetention: number;
                  uploadTtl: number;
                }
              >;
            };
            contentType: string;
            key?: string;
            owner: string;
            store: string;
            tenant?: string;
            url: string;
          },
          { id: string; jobId: string },
          Name
        >;
        restoreFromUrl: FunctionReference<
          "action",
          "internal",
          {
            allowPrivateNetwork?: boolean;
            config: {
              credentialsHandle: string;
              hash: string;
              onDeletedHandle?: string;
              onUploadedHandle?: string;
              stores: Record<
                string,
                {
                  accept?: Array<string>;
                  accountId?: string;
                  addressing?: "path" | "virtual";
                  appStorage?: {
                    deleteFiles: string;
                    fileMeta: string;
                    filePage: string;
                    fileUrls: string;
                    uploadUrl: string;
                  };
                  bucket?: string;
                  cacheControl?: string;
                  capabilities?: {
                    appKeys?: boolean;
                    batchDelete?: boolean;
                    conditionalPut?: boolean;
                    corsReadable?: boolean;
                    expiringLinks?: boolean;
                    list?: boolean;
                    maxLinkTtl?: number;
                    maxSinglePut?: number;
                    multipart?:
                      | false
                      | {
                          equalParts: boolean;
                          maxPart: number;
                          maxParts: number;
                          minPart: number;
                        };
                    publicUrls?: boolean;
                    responseOverrides?: boolean;
                    serverSideCopy?: boolean;
                    signedContentLength?: boolean;
                    signedContentType?: boolean;
                    storedHeaders?: boolean;
                    uploadPartCopy?: boolean;
                  };
                  endpoint?: string;
                  expireAfter?: number;
                  immutable: boolean;
                  jurisdiction?: "eu" | "fedramp";
                  keyPrefix: string;
                  linkTtl: number;
                  maxSize?: number;
                  multipartThreshold: number;
                  partSize: number;
                  pendingTtl: number;
                  provider:
                    | "s3"
                    | "r2"
                    | "b2"
                    | "minio"
                    | "maxio"
                    | "spaces"
                    | "wasabi"
                    | "railway"
                    | "gcs"
                    | "custom"
                    | "convex"
                    | "app";
                  publicBaseUrl?: string;
                  quota?: {
                    perOwner?: { bytes?: number; count?: number };
                    perTenant?: { bytes?: number; count?: number };
                  };
                  region?: string;
                  streamCopyMax: number;
                  tombstoneRetention: number;
                  uploadTtl: number;
                }
              >;
            };
            ref: string | { key: string; store: string; tenant?: string };
            url: string;
          },
          string,
          Name
        >;
      };
    };
    objects: {
      register: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          expiresAt?: number;
          key: string;
          metadata?: Record<string, any>;
          owner: string;
          store: string;
          tenant?: string;
        },
        string,
        Name
      >;
      updateMetadata: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          contentType?: string;
          expiresAt?: number | null;
          metadata?: Record<string, any>;
          ref: string | { key: string; store: string; tenant?: string };
        },
        null,
        Name
      >;
    };
    queries: {
      get: FunctionReference<
        "query",
        "internal",
        { ref: string | { key: string; store: string; tenant?: string } },
        null | {
          contentType?: string;
          createdAt: number;
          declaredSize?: number;
          deletedAt?: number;
          etag?: string;
          expiresAt?: number;
          failure?: string;
          forgotten?: true;
          id: string;
          key?: string;
          metadata?: Record<string, any>;
          origin: "upload" | "put" | "copy" | "adopted" | "url";
          owner: string;
          readyAt?: number;
          size?: number;
          status:
            | "pending"
            | "ready"
            | "replacing"
            | "deleting"
            | "deleted"
            | "failed";
          store: string;
          tenant?: string;
        },
        Name
      >;
      list: FunctionReference<
        "query",
        "internal",
        {
          owner: string;
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          store?: string;
          tenant?: string;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            contentType?: string;
            createdAt: number;
            declaredSize?: number;
            deletedAt?: number;
            etag?: string;
            expiresAt?: number;
            failure?: string;
            forgotten?: true;
            id: string;
            key?: string;
            metadata?: Record<string, any>;
            origin: "upload" | "put" | "copy" | "adopted" | "url";
            owner: string;
            readyAt?: number;
            size?: number;
            status:
              | "pending"
              | "ready"
              | "replacing"
              | "deleting"
              | "deleted"
              | "failed";
            store: string;
            tenant?: string;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        },
        Name
      >;
      listPrefix: FunctionReference<
        "query",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          paginationOpts: {
            cursor: string | null;
            endCursor?: string | null;
            id?: number;
            maximumBytesRead?: number;
            maximumRowsRead?: number;
            numItems: number;
          };
          prefix: string;
          store: string;
          tenant?: string;
        },
        {
          continueCursor: string;
          isDone: boolean;
          page: Array<{
            contentType?: string;
            createdAt: number;
            declaredSize?: number;
            deletedAt?: number;
            etag?: string;
            expiresAt?: number;
            failure?: string;
            forgotten?: true;
            id: string;
            key?: string;
            metadata?: Record<string, any>;
            origin: "upload" | "put" | "copy" | "adopted" | "url";
            owner: string;
            readyAt?: number;
            size?: number;
            status:
              | "pending"
              | "ready"
              | "replacing"
              | "deleting"
              | "deleted"
              | "failed";
            store: string;
            tenant?: string;
          }>;
          pageStatus?: "SplitRecommended" | "SplitRequired" | null;
          splitCursor?: string | null;
        },
        Name
      >;
      ping: FunctionReference<"query", "internal", {}, "ok", Name>;
      usage: FunctionReference<
        "query",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          owner: string;
          store: string;
          tenant?: string;
        },
        null | {
          owner?: {
            bytes: number;
            count: number;
            limits: { bytes?: number; count?: number };
          };
          tenant?: {
            bytes: number;
            count: number;
            limits: { bytes?: number; count?: number };
          };
        },
        Name
      >;
    };
    replace: {
      replace: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          contentType: string;
          expiresAt?: number;
          ref: string | { key: string; store: string; tenant?: string };
          size: number;
        },
        {
          id: string;
          target:
            | {
                expiresAt: number;
                headers: Record<string, string>;
                kind: "put";
                url: string;
              }
            | {
                expiresAt: number;
                kind: "multipart";
                partSize: number;
                parts: Array<{ partNumber: number; url: string }>;
              }
            | { kind: "convex"; url: string };
        },
        Name
      >;
      replaceFromAction: FunctionReference<
        "action",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          contentType: string;
          expiresAt?: number;
          ref: string | { key: string; store: string; tenant?: string };
          size: number;
        },
        {
          id: string;
          target:
            | {
                expiresAt: number;
                headers: Record<string, string>;
                kind: "put";
                url: string;
              }
            | {
                expiresAt: number;
                kind: "multipart";
                partSize: number;
                parts: Array<{ partNumber: number; url: string }>;
              }
            | { kind: "convex"; url: string };
        },
        Name
      >;
    };
    server: {
      head: FunctionReference<
        "action",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          ref: string | { key: string; store: string; tenant?: string };
        },
        null | {
          contentType?: string;
          etag: string;
          lastModified: number;
          size: number;
        },
        Name
      >;
      list: FunctionReference<
        "action",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          cursor?: string;
          limit?: number;
          prefix: string;
          store: string;
        },
        {
          cursor?: string;
          items: Array<{
            contentType?: string;
            etag: string;
            key: string;
            lastModified: number;
            size: number;
          }>;
        },
        Name
      >;
      put: FunctionReference<
        "action",
        "internal",
        {
          body: string | ArrayBuffer;
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          contentType: string;
          key?: string;
          metadata?: Record<string, any>;
          owner: string;
          store: string;
          tenant?: string;
        },
        string,
        Name
      >;
      read: FunctionReference<
        "action",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          range?: Array<number>;
          ref: string | { key: string; store: string; tenant?: string };
        },
        null | { headers: Record<string, string>; url: string },
        Name
      >;
    };
    uploads: {
      complete: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          ids: Array<string>;
          parts?: Array<{ etag: string; partNumber: number }>;
          storageId?: string;
        },
        null,
        Name
      >;
      create: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          contentDisposition?: string;
          contentType?: string;
          expiresAt?: number;
          key?: string;
          metadata?: Record<string, any>;
          owner: string;
          plainPut?: boolean;
          size: number;
          store: string;
          tenant?: string;
        },
        {
          id: string;
          target:
            | {
                expiresAt: number;
                headers: Record<string, string>;
                kind: "put";
                url: string;
              }
            | {
                expiresAt: number;
                kind: "multipart";
                partSize: number;
                parts: Array<{ partNumber: number; url: string }>;
              }
            | { kind: "convex"; url: string };
        },
        Name
      >;
      createBatch: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          items: Array<{
            contentType?: string;
            expiresAt?: number;
            key: string;
            size?: number;
          }>;
          overwrite?: boolean;
          owner: string;
          plainPut?: boolean;
          store: string;
          tenant?: string;
        },
        {
          ids: Array<string>;
          targets: Array<
            | {
                expiresAt: number;
                headers: Record<string, string>;
                kind: "put";
                url: string;
              }
            | {
                expiresAt: number;
                kind: "multipart";
                partSize: number;
                parts: Array<{ partNumber: number; url: string }>;
              }
            | { kind: "convex"; url: string }
          >;
        },
        Name
      >;
      startMultipart: FunctionReference<
        "action",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          contentDisposition?: string;
          contentType: string;
          expiresAt?: number;
          key?: string;
          metadata?: Record<string, any>;
          owner: string;
          size: number;
          store: string;
          tenant?: string;
        },
        {
          id: string;
          target:
            | {
                expiresAt: number;
                headers: Record<string, string>;
                kind: "put";
                url: string;
              }
            | {
                expiresAt: number;
                kind: "multipart";
                partSize: number;
                parts: Array<{ partNumber: number; url: string }>;
              }
            | { kind: "convex"; url: string };
        },
        Name
      >;
      uploadTarget: FunctionReference<
        "mutation",
        "internal",
        {
          config: {
            credentialsHandle: string;
            hash: string;
            onDeletedHandle?: string;
            onUploadedHandle?: string;
            stores: Record<
              string,
              {
                accept?: Array<string>;
                accountId?: string;
                addressing?: "path" | "virtual";
                appStorage?: {
                  deleteFiles: string;
                  fileMeta: string;
                  filePage: string;
                  fileUrls: string;
                  uploadUrl: string;
                };
                bucket?: string;
                cacheControl?: string;
                capabilities?: {
                  appKeys?: boolean;
                  batchDelete?: boolean;
                  conditionalPut?: boolean;
                  corsReadable?: boolean;
                  expiringLinks?: boolean;
                  list?: boolean;
                  maxLinkTtl?: number;
                  maxSinglePut?: number;
                  multipart?:
                    | false
                    | {
                        equalParts: boolean;
                        maxPart: number;
                        maxParts: number;
                        minPart: number;
                      };
                  publicUrls?: boolean;
                  responseOverrides?: boolean;
                  serverSideCopy?: boolean;
                  signedContentLength?: boolean;
                  signedContentType?: boolean;
                  storedHeaders?: boolean;
                  uploadPartCopy?: boolean;
                };
                endpoint?: string;
                expireAfter?: number;
                immutable: boolean;
                jurisdiction?: "eu" | "fedramp";
                keyPrefix: string;
                linkTtl: number;
                maxSize?: number;
                multipartThreshold: number;
                partSize: number;
                pendingTtl: number;
                provider:
                  | "s3"
                  | "r2"
                  | "b2"
                  | "minio"
                  | "maxio"
                  | "spaces"
                  | "wasabi"
                  | "railway"
                  | "gcs"
                  | "custom"
                  | "convex"
                  | "app";
                publicBaseUrl?: string;
                quota?: {
                  perOwner?: { bytes?: number; count?: number };
                  perTenant?: { bytes?: number; count?: number };
                };
                region?: string;
                streamCopyMax: number;
                tombstoneRetention: number;
                uploadTtl: number;
              }
            >;
          };
          id: string;
          owner: string;
          tenant?: string;
        },
        | {
            expiresAt: number;
            headers: Record<string, string>;
            kind: "put";
            url: string;
          }
        | {
            expiresAt: number;
            kind: "multipart";
            partSize: number;
            parts: Array<{ partNumber: number; url: string }>;
          }
        | { kind: "convex"; url: string },
        Name
      >;
    };
  };
