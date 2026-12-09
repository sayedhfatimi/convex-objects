# Guides

These guides are walkthroughs of three common jobs built on the component: pictures people upload from a browser, large videos with progress, and a worker that writes many files. Every code sample in them is type-checked, because the Convex functions come from `example/convex/guides/` and the React components from `example/web/guides/`, and each guide's flow runs as a test.

- [Profile pictures](profile-pictures.md): people upload a picture from the browser and everyone sees it, and the key idea is that a picture becomes the profile's only once its bytes are verified, in [`onUploaded`](../reference/hooks.md#onuploaded), with the store's [`accept`](../reference/stores.md#storesaccept) and [`maxSize`](../reference/stores.md#storesmaxsize) stopping the wrong file before any bytes move.
- [Video uploads](video-uploads.md): people upload videos of many gigabytes with a progress bar and a cancel button, and the key idea is a multipart upload started from an action, with part links that live long enough for a slow connection.
- [Worker outputs](worker-outputs.md): a worker writes a run's files to keys of its own and a manifest beside them, and the key idea is one call for many upload links, one call to report them, and the sweep for any it never reports.
