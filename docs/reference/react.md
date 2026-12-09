# React

The browser side of uploads and downloads, imported from `@sayedhfatimi/convex-objects/react`: a function that sends a file to an upload target, a headless upload hook, and the ticking clock that keeps download links fresh. The subpath needs React 18 or 19. Their types are under [React types](types.md#react-types).

The component can't authorise callers, so the browser never talks to it directly: `useUpload` calls two mutations of your own, which decide who may upload and then call [`createUpload`](uploads.md#createupload) and [`completeUpload`](uploads.md#completeupload).

## `uploadTo`

```ts
export async function uploadTo(
  target: UploadTarget,
  file: Blob,
  o: UploadOptions = {},
): Promise<UploadResult> {
```

Send a file to an upload target with `XMLHttpRequest`, for progress, and return what `completeUpload` needs. It uses no hook, so it works outside a component too.

**Parameters:**

- `target` ([`UploadTarget`](types.md#uploadtarget)), required. The target `createUpload`, `uploadLinks` or `replace` returned.
- `file` (`Blob`), required. The bytes: a `File` from an input, or any `Blob`. For a `kind: "put"` target its size must be the size the upload declared.
- `o` ([`UploadOptions`](types.md#uploadoptions)), default `{}`. Its fields:
  - `onProgress` (`(sent: number, total: number) => void`), optional. Called with the bytes sent so far and the file's size, across all parts.
  - `signal` (`AbortSignal`), optional. Aborts the upload, every part included.
  - `concurrency` (`number`), default `4`. How many parts of a multipart upload are sent at once.
  - `xhr` (`() => XMLHttpRequest`), optional. A factory for the requests, for tests.

**Returns:** `Promise<UploadResult>` ([`UploadResult`](types.md#uploadresult)): `{}` for a single `PUT`, `{ parts }` for a multipart upload, `{ storageId }` for Convex storage. Spread it into `completeUpload` with the object's id.

**Errors:** each is a plain `Error`.

- `The upload was aborted.`: `signal` was aborted. Its `name` is `"AbortError"`.
- `Network error while uploading.`: a request failed without an answer, such as a refused CORS preflight.
- `the signed upload URL expired before the bytes were sent`: the provider answered 403 with `Request has expired`. The message reads `Upload failed: the signed upload URL expired before the bytes were sent. Raise uploadTtl (default 15 minutes) for large or slow uploads.`, starting `Part <n> failed` for a part.
- `failed with HTTP`: any other error status. The message reads `Upload failed with HTTP <status>.` or `Part <n> failed with HTTP <status>.`
- `but the upload was signed for`: the file's size is not the size signed into a `kind: "put"` target. The message reads `The file is <size> bytes but the upload was signed for <declared> bytes.`; nothing is sent.
- `The part uploaded but its ETag is unreadable: the bucket's CORS rules must expose ETag (ExposeHeaders: ETag).`: a part's reply had no readable `ETag`.
- `Convex storage did not return a storageId.`: the Convex upload URL's answer had no `storageId`.

**Behaviour:**

- `kind: "put"`: one `PUT` of the file with every header of the target but `content-length`, which the browser sets from the file. An answer of 412 counts as sent: the link signed `If-None-Match: *` and found an object at the key, and `completeUpload` verifies the bytes that are there. Usually an earlier attempt already landed; on a fresh app-chosen key it can also mean bytes nobody registered were already there and the file was not written, and verification then checks those bytes against the declared type and `maxSize`.
- `kind: "multipart"`: each part is the file's `partSize` slice for its number, sent with no headers. When one part fails, the others are aborted.
- `kind: "convex"`: one `POST` with `content-type` set to the file's type, or `application/octet-stream` when it has none.

**See also:** [`useUpload`](#useupload), [`UploadTarget`](types.md#uploadtarget), [Multipart uploads](../uploads.md#multipart-uploads).

## `useUpload`

```ts
export function useUpload(h: {
  create: (file: File) => Promise<{ id: string; target: UploadTarget }>;
  complete: (args: {
    id: string;
    parts?: { partNumber: number; etag: string }[];
    storageId?: string;
  }) => Promise<unknown>;
}) {
```

A headless upload hook: it calls your `create` mutation, sends the file with [`uploadTo`](#uploadto), then calls your `complete` mutation, and keeps progress and state for your UI.

**Parameters:**

- `h` (object), required. Your two functions:
  - `create` (`(file: File) => Promise<{ id: string; target: UploadTarget }>`), required. Registers the upload: usually a `useMutation` of your mutation that calls `createUpload` (or an action, for multipart).
  - `complete` (`(args: { id: string; parts?: { partNumber: number; etag: string }[]; storageId?: string }) => Promise<unknown>`), required. Reports it sent: usually a `useMutation` of your mutation that calls `completeUpload`.

**Returns:** an object with:

- `upload` (`(file: File) => Promise<string>`): starts an upload of `file` and resolves with the object's id once `complete` has returned. It rejects with the error, which is also kept in `error`.
- `progress` (`number`): from 0 to 100.
- `state` ([`UploadState`](types.md#uploadstate)): `"idle"`, `"uploading"`, `"completing"`, `"done"` or `"error"`.
- `error` (`Error | undefined`): the last upload's error, cleared when the next starts.
- `abort` (`() => void`): aborts the upload in progress.

**Behaviour:**

- Starting an upload aborts the one in progress, whose `upload` promise then rejects without changing `state`, `progress` or `error`. Unmounting aborts too.
- `progress` follows the bytes `uploadTo` reports, and is 100 once `complete` has returned.
- The functions are read at each call, so they may change between renders.

**Example:**

```tsx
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
```

**See also:** [`uploadTo`](#uploadto), [`createUpload`](uploads.md#createupload), [Video uploads](../guides/video-uploads.md), [Profile pictures](../guides/profile-pictures.md).

## `useTimeBucket`

```ts
export function useTimeBucket(ms = 300_000): number {
```

The start of the current time bucket, in epoch milliseconds, re-rendering exactly at each bucket boundary. Pass it as `at` to a subscribed query that signs download links.

**Parameters:**

- `ms` (`number`), default `300_000`. The bucket's length in milliseconds: five minutes, the bucket links are signed for.

**Returns:** `number`: the start of the bucket the clock is in, `Math.floor(Date.now() / ms) * ms`.

**Behaviour:**

- A subscribed query re-runs when its arguments or the data it read change, not when time passes. A ticking `at` among its arguments makes it re-run every bucket, so a long-open page never holds an expired link.
- With the default length, every component on the page ticks together, and each tick moves [`downloadUrl`](downloads.md#downloadurl) to the next bucket's link.

**Example:**

```tsx
/** A link that stays valid however long the page is open. */
export function FileLink({ id }: { id: string }) {
  const at = useTimeBucket(); // ticks every five minutes
  const href = useQuery(api.readmeExamples.fileUrl, { id, at });
  return href ? <a href={href}>Open</a> : null;
}
```

**See also:** [`downloadUrl`](downloads.md#downloadurl), [Links signed in a query, and the ticking `at`](../downloads.md#links-signed-in-a-query-and-the-ticking-at).
