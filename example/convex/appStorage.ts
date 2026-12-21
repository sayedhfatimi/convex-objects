import { appStorageFunctions } from "../../src/client/index.js";

/**
 * The five functions the `app` store calls to reach this deployment's own
 * file storage (declared as `app` in `objects.ts`).
 */
export const { uploadUrl, fileUrls, fileMeta, filePage, deleteFiles } =
  appStorageFunctions();
