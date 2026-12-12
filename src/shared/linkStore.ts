import { assertStoreKey } from "./keys.js";
import {
  type Capabilities,
  capabilityError,
  ObjectsError,
  type RuntimeConfig,
  type StoreConfig,
} from "./types.js";
import { checkExpiresAt } from "./units.js";
import {
  checkNoType,
  checkPlainPut,
  checkSinglePut,
  checkSize,
  checkType,
  NO_TYPE,
  type RuleStore,
} from "./uploadRules.js";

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

/** An `uploadLinks` item, as `createBatch` takes it. */
export type LinkItem = {
  key: string;
  contentType?: string;
  size?: number;
  expiresAt?: number;
};

/**
 * Every `uploadLinks` refusal the config alone decides, before anything
 * stored is read: the store's (`checkLinksStore`), each item's expiry, a
 * key named twice, then each item's own rules (`checkNewLinkItem` for
 * every item, then each item's type and key as `insertPending` checks
 * them). `createBatch` runs it first, and the client runs it on a long
 * list from an action before sending any chunk, so a list of any length
 * fails on these in the same order, with the same code and message for an
 * `ObjectsError` (a plain `Error` thrown in the app's action isn't wrapped
 * as one from a chunk's `runMutation` is). What depends on
 * stored state (a key taken, the quota used up, which items `overwrite`
 * replaces) is refused after, by the transaction that holds the item.
 *
 * With `overwrite`, whether an item is new or replaces an object is stored
 * state, and a replace is checked under the config its object was created
 * under, so only a missing type is refused here (it is either way); a new
 * item's other rules are checked once it is known to be new.
 */
export function checkLinkItems(
  store: RuleStore,
  items: readonly LinkItem[],
  o: { overwrite?: boolean; plainPut?: boolean },
): void {
  checkLinksStore(store.name, store.config, store.caps, o);
  for (const { expiresAt } of items) checkExpiresAt(expiresAt);
  const seen = new Set<string>();
  for (const { key } of items) {
    if (seen.has(key)) {
      throw new ObjectsError(
        "KEY_TAKEN",
        `key "${key}" is already registered in store "${store.name}" (named twice in this batch)`,
      );
    }
    seen.add(key);
  }
  if (o.overwrite) {
    for (const item of items) {
      if (item.contentType === undefined) throw new Error(NO_TYPE);
    }
    return;
  }
  for (const item of items) checkNewLinkItem(store, item, o.plainPut);
  for (const item of items) {
    if (item.contentType === undefined) checkNoType(store);
    else checkType(store, item.contentType);
    assertStoreKey(store, item.key);
  }
}

/**
 * A new `uploadLinks` item's size and type rules, in 0.2.1's order: the
 * quota's size rule, then the type, then the size against the store.
 */
export function checkNewLinkItem(
  store: RuleStore,
  item: LinkItem,
  plainPut: boolean | undefined,
): void {
  if (item.size === undefined && store.config.quota) {
    throw new ObjectsError(
      "QUOTA",
      `store "${store.name}" has a quota, so every item needs a size`,
    );
  }
  if (item.contentType === undefined && !plainPut) throw new Error(NO_TYPE);
  checkSize(store, item.size);
  if (plainPut) checkPlainPut(store, item.size);
  checkSinglePut(store, item.size);
}
