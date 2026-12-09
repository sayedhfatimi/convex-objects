import type { Capabilities } from "../../shared/types.js";
import type { ObjectAdapter } from "../types.js";
import { getCors } from "./cors.js";
import { capabilityError } from "./errors.js";
import {
  abortMultipart,
  completeMultipart,
  createMultipart,
  presignPart,
  uploadPart,
  uploadPartCopy,
} from "./multipart.js";
import {
  copy,
  deleteMany,
  deleteOne,
  get,
  head,
  list,
  presignGet,
  presignPut,
  put,
} from "./ops.js";

export type { S3Target } from "./target.js";
export { objectUrl, resolveTarget } from "./target.js";

/**
 * The S3 adapter for one store's capabilities (its preset's, with a `custom`
 * store's override): they decide what is signed (`signedContentType`), what is
 * refused with `CAPABILITY` (`responseOverrides`, `maxLinkTtl`, server-side
 * copy, multipart, CORS reads) and how deletes batch.
 */
export function createS3Adapter(capabilities: Capabilities): ObjectAdapter {
  const need = (capability: keyof Capabilities, what: string) => {
    if (!capabilities[capability]) throw capabilityError(capability, what);
  };
  return {
    capabilities,
    presignPut: (ctx, key, o) => presignPut(capabilities, ctx, key, o),
    presignGet: (ctx, key, o) => presignGet(capabilities, ctx, key, o),
    presignPart: async (ctx, key, uploadId, n, o) => {
      need("multipart", "multipart upload");
      return presignPart(capabilities, ctx, key, uploadId, n, o);
    },
    head,
    get,
    put,
    list,
    delete: deleteOne,
    deleteMany: (ctx, keys) => deleteMany(capabilities, ctx, keys),
    copy: async (ctx, fromKey, toKey, o) => {
      need("serverSideCopy", "server-side copy");
      return copy(ctx, fromKey, toKey, o);
    },
    createMultipart: async (ctx, key, o) => {
      need("multipart", "multipart upload");
      return createMultipart(ctx, key, o);
    },
    uploadPart,
    uploadPartCopy: async (ctx, key, uploadId, n, fromKey, range) => {
      need("uploadPartCopy", "copying a part server-side");
      return uploadPartCopy(ctx, key, uploadId, n, fromKey, range);
    },
    completeMultipart,
    abortMultipart,
    getCors: async (ctx) => {
      need("corsReadable", "reading the bucket's CORS rules");
      return getCors(ctx);
    },
  };
}
