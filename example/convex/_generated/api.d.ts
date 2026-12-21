/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as appStorage from "../appStorage.js";
import type * as auth from "../auth.js";
import type * as backendProbes from "../backendProbes.js";
import type * as fileNames from "../fileNames.js";
import type * as guides_profilePictures from "../guides/profilePictures.js";
import type * as guides_videoUploads from "../guides/videoUploads.js";
import type * as guides_workerOutputs from "../guides/workerOutputs.js";
import type * as http from "../http.js";
import type * as objects from "../objects.js";
import type * as probePattern from "../probePattern.js";
import type * as probes from "../probes.js";
import type * as readmeExamples from "../readmeExamples.js";
import type * as referenceNames from "../referenceNames.js";
import type * as referenceSignatures from "../referenceSignatures.js";
import type * as uploads from "../uploads.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  appStorage: typeof appStorage;
  auth: typeof auth;
  backendProbes: typeof backendProbes;
  fileNames: typeof fileNames;
  "guides/profilePictures": typeof guides_profilePictures;
  "guides/videoUploads": typeof guides_videoUploads;
  "guides/workerOutputs": typeof guides_workerOutputs;
  http: typeof http;
  objects: typeof objects;
  probePattern: typeof probePattern;
  probes: typeof probes;
  readmeExamples: typeof readmeExamples;
  referenceNames: typeof referenceNames;
  referenceSignatures: typeof referenceSignatures;
  uploads: typeof uploads;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  objects: import("../../../src/component/_generated/component.js").ComponentApi<"objects">;
  docs: import("../../../src/component/_generated/component.js").ComponentApi<"docs">;
  profilePictures: import("../../../src/component/_generated/component.js").ComponentApi<"profilePictures">;
  videoUploads: import("../../../src/component/_generated/component.js").ComponentApi<"videoUploads">;
  workerOutputs: import("../../../src/component/_generated/component.js").ComponentApi<"workerOutputs">;
  backendProbes: import("../../../src/component/_generated/component.js").ComponentApi<"backendProbes">;
};
