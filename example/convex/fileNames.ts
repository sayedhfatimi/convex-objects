/**
 * The providers whose download links can carry a file name: those with the
 * `responseOverrides` capability (see the capability table in the docs).
 * The example page shows its "download" link only on their stores, rather
 * than asking a store that would refuse with `CAPABILITY`.
 */
export const FILE_NAME_PROVIDERS: ReadonlySet<string> = new Set([
  "s3",
  "r2",
  "minio",
  "gcs",
]);
