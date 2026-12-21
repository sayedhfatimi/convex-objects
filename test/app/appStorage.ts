import { appStorageFunctions } from "../../src/client/index.js";

/** The test app's own file storage, mounted as an adopter mounts it (one line). */
export const { uploadUrl, fileUrls, fileMeta, filePage, deleteFiles } =
  appStorageFunctions();
