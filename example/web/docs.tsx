/**
 * The React samples of the README and the docs' topic pages: every `tsx`
 * block there is copied from this file or from `main.tsx`, so `tsc -p
 * example/web` type-checks them (`example/convex/samples.test.ts` holds each
 * copy to it). The example page doesn't render these components.
 */
import { useMutation, useQuery } from "convex/react";
import { useTimeBucket, useUpload } from "../../src/react/index.js";
import { api } from "../convex/_generated/api";

/** Uploads one file through your two mutations, with progress. */
export function UploadButton() {
  const startUpload = useMutation(api.readmeExamples.startUpload);
  const finishUpload = useMutation(api.readmeExamples.finishUpload);
  const { upload, progress, state, error } = useUpload({
    create: (file) =>
      startUpload({
        contentType: file.type || "application/octet-stream",
        size: file.size,
      }),
    complete: (sent) => finishUpload(sent),
  });
  return (
    <label>
      <input
        type="file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) upload(file).catch(() => {}); // kept in `error`
        }}
      />
      {state === "uploading" && ` ${Math.round(progress)}%`}
      {error && ` ${error.message}`}
    </label>
  );
}

/** A link that stays valid however long the page is open. */
export function FileLink({ id }: { id: string }) {
  const at = useTimeBucket(); // ticks every five minutes
  const href = useQuery(api.readmeExamples.fileUrl, { id, at });
  return href ? <a href={href}>Open</a> : null;
}

/** Uploads to Convex storage: the same hook, and the storage id goes to `finishUpload`. */
export function MediaUpload() {
  const startMediaUpload = useMutation(api.readmeExamples.startMediaUpload);
  const finishUpload = useMutation(api.readmeExamples.finishUpload);
  const { upload, state } = useUpload({
    create: (file) =>
      startMediaUpload({ contentType: file.type, size: file.size }),
    complete: ({ id, storageId }) =>
      finishUpload(storageId === undefined ? { id } : { id, storageId }),
  });
  return (
    <input
      type="file"
      accept="image/*,application/pdf"
      disabled={state === "uploading"}
      onChange={(e) => {
        const file = e.target.files?.[0];
        if (file) upload(file).catch(() => {});
      }}
    />
  );
}
