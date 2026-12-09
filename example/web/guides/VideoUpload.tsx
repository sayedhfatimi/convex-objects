/**
 * The React side of the "Video uploads" guide (docs/guides/video-uploads.md):
 * its `tsx` blocks are copied from here.
 */
import { useAction, useMutation } from "convex/react";
import { useRef, useState } from "react";
import { useUpload } from "../../../src/react/index.js";
import { api } from "../../convex/_generated/api";

export function VideoUploader() {
  const start = useAction(api.guides.videoUploads.startVideoUpload);
  const finish = useMutation(api.guides.videoUploads.finishVideoUpload);
  const cancel = useMutation(api.guides.videoUploads.cancelVideoUpload);
  const [title, setTitle] = useState("");
  // The id of the upload in flight, so Cancel can delete it.
  const current = useRef<string | null>(null);
  const { upload, progress, state, error, abort } = useUpload({
    create: async (file) => {
      current.current = null; // a new upload: forget the last one's id
      const started = await start({
        title,
        contentType: file.type,
        size: file.size,
      });
      current.current = started.id;
      return started;
    },
    complete: ({ id, parts }) =>
      finish(parts === undefined ? { id } : { id, parts }),
  });
  const busy = state === "uploading" || state === "completing";
  return (
    <section>
      <input value={title} onChange={(e) => setTitle(e.target.value)} />
      <input
        type="file"
        accept="video/*"
        disabled={busy || title === ""}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) upload(file).catch(() => {}); // shown from `error`
        }}
      />
      {busy && <progress value={progress} max={100} />}
      {state === "uploading" && (
        <button
          type="button"
          onClick={() => {
            abort(); // stops every part in flight
            const id = current.current;
            if (id !== null) cancel({ id }); // frees the parts and the quota now
          }}
        >
          Cancel
        </button>
      )}
      {state === "done" && "Uploaded. It appears in your library once checked."}
      {error && error.name !== "AbortError" && error.message}
    </section>
  );
}
