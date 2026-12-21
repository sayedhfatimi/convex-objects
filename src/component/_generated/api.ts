/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as check from "../check.js";
import type * as cleaned from "../cleaned.js";
import type * as config from "../config.js";
import type * as credentials from "../credentials.js";
import type * as deletes from "../deletes.js";
import type * as downloads from "../downloads.js";
import type * as hooks from "../hooks.js";
import type * as housekeeping from "../housekeeping.js";
import type * as jobs_adopt from "../jobs/adopt.js";
import type * as jobs_copy from "../jobs/copy.js";
import type * as jobs_jobs from "../jobs/jobs.js";
import type * as jobs_move from "../jobs/move.js";
import type * as jobs_prefix from "../jobs/prefix.js";
import type * as jobs_sides from "../jobs/sides.js";
import type * as jobs_steps from "../jobs/steps.js";
import type * as jobs_transfer from "../jobs/transfer.js";
import type * as jobs_urlGuard from "../jobs/urlGuard.js";
import type * as jobs_urls from "../jobs/urls.js";
import type * as objects from "../objects.js";
import type * as orphans from "../orphans.js";
import type * as queries from "../queries.js";
import type * as replace from "../replace.js";
import type * as retired from "../retired.js";
import type * as server from "../server.js";
import type * as storage from "../storage.js";
import type * as strays from "../strays.js";
import type * as uploadChecks from "../uploadChecks.js";
import type * as uploads from "../uploads.js";
import type * as usage from "../usage.js";
import type * as verify from "../verify.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import { anyApi, componentsGeneric } from "convex/server";

const fullApi: ApiFromModules<{
  check: typeof check;
  cleaned: typeof cleaned;
  config: typeof config;
  credentials: typeof credentials;
  deletes: typeof deletes;
  downloads: typeof downloads;
  hooks: typeof hooks;
  housekeeping: typeof housekeeping;
  "jobs/adopt": typeof jobs_adopt;
  "jobs/copy": typeof jobs_copy;
  "jobs/jobs": typeof jobs_jobs;
  "jobs/move": typeof jobs_move;
  "jobs/prefix": typeof jobs_prefix;
  "jobs/sides": typeof jobs_sides;
  "jobs/steps": typeof jobs_steps;
  "jobs/transfer": typeof jobs_transfer;
  "jobs/urlGuard": typeof jobs_urlGuard;
  "jobs/urls": typeof jobs_urls;
  objects: typeof objects;
  orphans: typeof orphans;
  queries: typeof queries;
  replace: typeof replace;
  retired: typeof retired;
  server: typeof server;
  storage: typeof storage;
  strays: typeof strays;
  uploadChecks: typeof uploadChecks;
  uploads: typeof uploads;
  usage: typeof usage;
  verify: typeof verify;
}> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
> = anyApi as any;

export const components = componentsGeneric() as unknown as {
  verify: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"verify">;
  transfer: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"transfer">;
  callbacks: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"callbacks">;
  cleanup: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"cleanup">;
};
