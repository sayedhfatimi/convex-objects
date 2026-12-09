import type { StoreConfig } from "../shared/types.js";
import { convexAdapter } from "./convex.js";
import { adapterKindOf, capabilitiesOf } from "./presets.js";
import { createS3Adapter } from "./s3/index.js";
import type { ObjectAdapter } from "./types.js";

export { capabilitiesOf } from "./presets.js";

export type AdapterKind = "s3" | "convex";

/** Built-in adapters, made per store (an S3 store's capabilities shape its adapter). */
const builtIn: Partial<
  Record<AdapterKind, (store: StoreConfig) => ObjectAdapter>
> = {
  s3: (store) => createS3Adapter(capabilitiesOf(store)),
  convex: () => convexAdapter,
};

const registered = new Map<AdapterKind, ObjectAdapter>();

/** Replaces the adapter of a kind for every store (tests plug the fake in here). */
export function registerAdapter(
  kind: AdapterKind,
  adapter: ObjectAdapter,
): void {
  registered.set(kind, adapter);
}

/** Drops every adapter `registerAdapter` set, restoring the built-in ones. */
export function resetAdapters(): void {
  registered.clear();
}

/** Convex file storage has its own adapter; every other provider speaks S3. */
export function adapterFor(store: StoreConfig): ObjectAdapter {
  const kind: AdapterKind = adapterKindOf(store);
  const adapter = registered.get(kind) ?? builtIn[kind]?.(store);
  if (!adapter) throw new Error(`no ${kind} adapter registered`);
  return adapter;
}
