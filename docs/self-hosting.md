# Self-hosting

This page covers what differs on a self-hosted Convex backend, and what Convex's export and import carry for the component's tables and files, wherever the deployment runs.

The component runs entirely in Convex's default runtime (components can't hold `"use node"` files): signing uses Web Crypto, and bodies stream rather than being held in memory, so the same code runs on Convex's cloud and on a self-hosted backend.

## Copies into or out of Convex storage

A copy or move whose source or destination is a Convex-storage store, the component's own (`convex`) or your app's (`app`), fetches that store's upload or serving URLs from inside a component action; so do a [`put`](reference/server-side.md#put) and URL transfers on an `app` store, which write through your app's upload URLs. Those URLs carry the backend's `CONVEX_CLOUD_ORIGIN`. On Convex's cloud that origin is public, so nothing is needed. On a self-hosted backend, **`CONVEX_CLOUD_ORIGIN` must be reachable from inside the backend itself**: an origin that only works from your machine (a published port such as `http://127.0.0.1:3210` that maps to a container, or a hostname only your network resolves) makes those copies fail. Set it to an address the backend's own process can reach, or make the public one resolve from inside.

The URL guard doesn't apply to these URLs, which the component makes itself, so an `http` or private `CONVEX_CLOUD_ORIGIN` needs no `allowPrivateNetwork`. Uploads and downloads in browsers use the same URLs from outside, so they must be reachable from there as well.

## Providers on your own network

A store's endpoint may be `http` or a private address (a MinIO on your LAN): the URL guard applies only to URLs your app passes for URL transfers. Those transfers to or from your own network need `allowPrivateNetwork: true` on the call ([Copy and move](copy-and-move.md#the-url-guard)), and so do tests against a local server.

## Export and import

Measured with `convex export --include-file-storage` and `convex import --replace-all` into a fresh deployment running the same code:

- The export carries the component: each of its tables under `_components/<mount>/<table>/`, its file storage's metadata under `_components/<mount>/_storage/`, and the file bytes alongside.
- The import restores the component's tables with the **same document ids and creation times**, its files with the **same storage ids**, and the bytes. Object ids, and every reference your app holds to them, stay valid.
- **Storage URLs change** between deployments (the host differs, and the component's id in the URL), which is why the component stores only storage ids and never a URL, and why you shouldn't store a Convex-storage link either: sign a fresh one.

Objects in S3-compatible stores are not in the export: only their rows are. After importing into a deployment that uses other buckets, copy the bytes across (with your provider's tools, or [`restoreFromUrl`](reference/jobs.md#restorefromurl) from signed links to the old bucket), or point the stores at the same buckets.

An export taken without `--include-file-storage` has the rows of Convex-storage objects but not their files.
