import type { StoreConfig } from "../shared/types.js";
import { appAdapter } from "./app.js";
import { convexAdapter } from "./convex.js";
import { adapterKindOf, capabilitiesOf } from "./presets.js";
import { createS3Adapter } from "./s3/index.js";
import type { ObjectAdapter } from "./types.js";

export { capabilitiesOf } from "./presets.js";

export type AdapterKind = "s3" | "convex" | "app";

/** Built-in adapters, made per store (an S3 store's capabilities shape its adapter). */
const builtIn: Partial<
  Record<AdapterKind, (store: StoreConfig) => ObjectAdapter>
> = {
  s3: (store) => createS3Adapter(capabilitiesOf(store)),
  convex: () => convexAdapter,
  app: () => appAdapter,
};

const registered = new Map<AdapterKind, ObjectAdapter>();
const byEndpoint = new Map<string, ObjectAdapter>();

/**
 * Replaces the adapter of a kind for every store (tests plug the fake in
 * here). `endpoint` is `@internal`, for tests only: the adapter then serves
 * only S3 stores declared at that endpoint (two fakes stand in for two
 * providers).
 */
export function registerAdapter(
  kind: AdapterKind,
  adapter: ObjectAdapter,
  o?: {
    /** @internal Tests only: serve just the S3 stores at this endpoint. */
    endpoint?: string;
  },
): void {
  if (o?.endpoint !== undefined) byEndpoint.set(o.endpoint, adapter);
  else registered.set(kind, adapter);
}

/** Drops every adapter `registerAdapter` set, restoring the built-in ones. */
export function resetAdapters(): void {
  registered.clear();
  byEndpoint.clear();
}

/** Convex file storage has its own adapter, and so does the app's; every other provider speaks S3. */
export function adapterFor(store: StoreConfig): ObjectAdapter {
  const kind: AdapterKind = adapterKindOf(store);
  const adapter =
    (store.endpoint === undefined
      ? undefined
      : byEndpoint.get(store.endpoint)) ??
    registered.get(kind) ??
    builtIn[kind]?.(store);
  if (!adapter) throw new Error(`no ${kind} adapter registered`);
  return adapter;
}
