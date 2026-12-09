import type { StoreConfig } from "../shared/types.js";
import { adapterKindOf } from "./presets.js";
import type { ObjectAdapter } from "./types.js";

export { capabilitiesOf } from "./presets.js";

export type AdapterKind = "s3" | "convex";

const adapters = new Map<AdapterKind, ObjectAdapter>();

/** Tasks 4 and 5 plug the S3 and Convex adapters in here. */
export function registerAdapter(
  kind: AdapterKind,
  adapter: ObjectAdapter,
): void {
  adapters.set(kind, adapter);
}

/** Convex file storage has its own adapter; every other provider speaks S3. */
export function adapterFor(store: StoreConfig): ObjectAdapter {
  const kind: AdapterKind = adapterKindOf(store);
  const adapter = adapters.get(kind);
  if (!adapter) throw new Error(`no ${kind} adapter registered`);
  return adapter;
}
