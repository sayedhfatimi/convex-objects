/**
 * The React side of the "Profile pictures" guide
 * (docs/guides/profile-pictures.md): its `tsx` blocks are copied from here.
 */
import { useMutation, useQuery } from "convex/react";
import { useTimeBucket, useUpload } from "../../../src/react/index.js";
import { api } from "../../convex/_generated/api";

/** The picker: the browser offers only the types the store accepts. */
export function AvatarPicker() {
  const start = useMutation(api.guides.profilePictures.startAvatarUpload);
  const finish = useMutation(api.guides.profilePictures.finishAvatarUpload);
  const { upload, state, error } = useUpload({
    create: (file) => start({ contentType: file.type, size: file.size }),
    complete: ({ id }) => finish({ id }),
  });
  return (
    <label>
      Change picture{" "}
      <input
        type="file"
        accept="image/png,image/jpeg,image/webp"
        disabled={state === "uploading" || state === "completing"}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file && file.size > 5_000_000) return; // the store's maxSize
          if (file) upload(file).catch(() => {}); // shown from `error`
        }}
      />
      {state === "done" && " Sent: it shows once it is checked."}
      {error && ` ${error.message}`}
    </label>
  );
}

/** Someone's picture: the link is re-signed as `at` ticks, so it never goes stale. */
export function Avatar({ userId }: { userId: string }) {
  const at = useTimeBucket();
  const src = useQuery(api.guides.profilePictures.avatarUrl, { userId, at });
  if (!src) return <span className="avatar-placeholder" />;
  return <img src={src} alt="" width={48} height={48} />;
}
