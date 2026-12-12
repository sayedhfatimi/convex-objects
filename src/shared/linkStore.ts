import { capabilityError } from "../providers/s3/errors.js";
import {
  type Capabilities,
  ObjectsError,
  type RuntimeConfig,
  type StoreConfig,
} from "./types.js";

/** A store of the config by name: `NOT_FOUND` for one not declared. */
export function storeNamed(config: RuntimeConfig, name: string): StoreConfig {
  const store = config.stores[name];
  if (!store) throw new ObjectsError("NOT_FOUND", `unknown store "${name}"`);
  return store;
}

/**
 * `uploadLinks`' refusals about the store, in `createBatch`'s order: app
 * keys, `overwrite` with `plainPut`, `overwrite` on an `immutable` store.
 * The client runs them too before splitting a long list from an action, so
 * any length fails the way one batch does.
 */
export function checkLinksStore(
  name: string,
  store: StoreConfig,
  caps: Pick<Capabilities, "appKeys">,
  o: { overwrite?: boolean; plainPut?: boolean },
): void {
  if (!caps.appKeys) throw capabilityError("appKeys", "app-chosen keys");
  if (o.overwrite && o.plainPut) {
    throw new Error(
      "overwrite and plainPut can't be combined: a replace signs its headers",
    );
  }
  if (o.overwrite && store.immutable) {
    throw new ObjectsError(
      "IMMUTABLE",
      `store "${name}" is immutable: uploadLinks can't overwrite its objects`,
    );
  }
}
